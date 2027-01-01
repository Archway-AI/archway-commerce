import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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

async function runCliAsync(cliPath: string, args: string[], cwd: string) {
  return execFileAsync(process.execPath, [cliPath, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "" },
  }).then(
    (r) => ({ status: 0, stdout: r.stdout, stderr: r.stderr }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({ status: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }),
  );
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
  assert.match(mcp.stdout, /\$ARCHWAY_MCP_KEY/);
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

test("npm pack builds a standalone distributable CLI tarball that runs help, mcp config, doctor, and reconciliation in an isolated directory", async (t) => {
  const isolated = realpathSync(mkdtempSync(join(tmpdir(), "archway-cli-pack-")));
  t.after(() => rmSync(isolated, { recursive: true, force: true }));
  const packDir = join(isolated, "tarball");
  const extractDir = join(isolated, "extracted");
  const workDir = join(isolated, "work");
  mkdirSync(packDir);
  mkdirSync(extractDir);
  mkdirSync(workDir);

  const packed = spawnSync("npm", ["pack", "--pack-destination", packDir], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(packed.status, 0, `npm pack failed: ${packed.stdout}\n${packed.stderr}`);
  const tgzName = packed.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  assert.ok(tgzName && tgzName.endsWith(".tgz"), `expected .tgz filename from npm pack, got: ${packed.stdout}`);
  const tgzPath = join(packDir, tgzName);
  assert.ok(existsSync(tgzPath), `packed tarball missing at ${tgzPath}`);

  const untar = spawnSync("tar", ["-xzf", tgzPath, "-C", extractDir], { encoding: "utf8" });
  assert.equal(untar.status, 0, `tar extract failed: ${untar.stderr}`);

  const unpackedRoot = join(extractDir, "package");
  const manifest = JSON.parse(readFileSync(join(unpackedRoot, "package.json"), "utf8")) as {
    name: string;
    private?: boolean;
    bin?: Record<string, string>;
    exports?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  assert.equal(manifest.name, "@archway/commerce-cli");
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.bin?.archway, "./src/cli.ts");
  assert.equal(manifest.exports?.["."], "./src/cli.ts");
  assert.equal(manifest.exports?.["./doctor"], "./src/doctor.ts");
  assert.equal(manifest.exports?.["./mcp-config"], "./src/mcp-config.ts");
  assert.equal(manifest.exports?.["./reconciliation"], "./src/reconciliation.ts");
  for (const dep of ["@babel/parser", "graphql", "liquidjs", "smol-toml"]) {
    assert.ok(manifest.dependencies?.[dep], `missing runtime dependency ${dep}`);
  }

  const packedFiles = listFilesRecursive(unpackedRoot);
  assert.ok(packedFiles.includes("src/cli.ts"), "tarball must include src/cli.ts");
  assert.ok(packedFiles.includes("src/reconciliation.ts"), "tarball must include src/reconciliation.ts");
  assert.ok(packedFiles.includes("README.md"), "tarball must include README.md");
  assert.deepEqual(packedFiles.filter((f) => f.endsWith(".test.ts")), [], "tarball must not ship test files");

  const packedCli = join(unpackedRoot, manifest.bin!.archway);
  assert.ok(existsSync(packedCli));
  assert.throws(() => createRequire(join(workDir, "probe.js")).resolve("graphql"), { code: "MODULE_NOT_FOUND" });
  const closure = staticClosure(packedCli);
  assert.deepEqual(closure.packages, []);
  for (const file of closure.files) {
    assert.ok(!relative(unpackedRoot, file).startsWith(".."), `packed CLI import escapes tarball: ${file}`);
  }

  const helpOut = await runCliAsync(packedCli, ["--help"], workDir);
  assert.equal(helpOut.status, 0, helpOut.stderr);
  assert.match(helpOut.stdout, /Usage: archway doctor/);
  assert.match(helpOut.stdout, /Usage: archway payments reconciliation list/);
  assert.equal(helpOut.stderr, "");

  const mcpOut = await runCliAsync(packedCli, ["mcp", "config", "--client", "cursor"], workDir);
  assert.equal(mcpOut.status, 0, mcpOut.stderr);
  const mcpJson = JSON.parse(mcpOut.stdout) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
  assert.equal(mcpJson.mcpServers["archway-commerce"].command, "archway-commerce-mcp");
  assert.deepEqual(mcpJson.mcpServers["archway-commerce"].args, ["--toolsets", "core"]);
  assert.equal(mcpJson.mcpServers["archway-commerce"].env.ARCHWAY_AGENT_KEY, "$ARCHWAY_MCP_KEY");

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
      return res.writeHead(200, { "content-type": "application/json", "x-archway-version": "0.1.0-beta.8" }).end(JSON.stringify({ ok: true }));
    }
    if (req.url === "/") {
      return res.writeHead(200, { "content-type": "application/json", "x-archway-version": "0.1.0-beta.8" }).end(JSON.stringify({
        service: "archway-commerce",
        version: "0.1.0-beta.8",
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
        providerReferenceId: "CAP-99",
        resolvedBy: "person:owner-1",
        resolvedAt: "2026-04-01T10:02:00.000Z",
      }));
    }
    return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
  });

  const doctorOut = await runCliAsync(packedCli, ["doctor", "--api-url", stubUrl, "--admin-url", stubUrl, "--json"], workDir);
  assert.equal(doctorOut.status, 0, doctorOut.stdout + doctorOut.stderr);
  const doctorReport = JSON.parse(doctorOut.stdout) as { ok: boolean; checks: { name: string; status: string; detail: string }[] };
  assert.equal(doctorReport.ok, true);
  const versionCheck = doctorReport.checks.find((c) => c.name === "engine / image version");
  assert.equal(versionCheck?.status, "ok");
  assert.match(versionCheck?.detail ?? "", /engine 0\.1\.0-beta\.8/);

  const listOut = await runCliAsync(
    packedCli,
    ["payments", "reconciliation", "list", "--api-url", stubUrl, "--org-id", ORG, "--token", OWNER_KEY],
    workDir,
  );
  assert.equal(listOut.status, 0, listOut.stderr);
  assert.match(listOut.stdout, /op_pp_42 \[paypal\/confirm\] state=reconciling amount=4999 USD/);
  assert.match(listOut.stdout, /order=#1099 orderId=00000000-0000-4000-8000-000000000099 checkout=00000000-0000-4000-8000-000000000088 ref=CAP-99/);
  assert.match(listOut.stdout, /REF-99 status=COMPLETED amount=4999 USD/);
  assert.doesNotMatch(listOut.stdout, /\[paypal\/operation\]|at=null|tag=null/);
  assert.ok(!listOut.stdout.includes(OWNER_KEY));

  const resolveOut = await runCliAsync(
    packedCli,
    [
      "payments", "reconciliation", "resolve",
      "--api-url", stubUrl, "--org-id", ORG, "--token", OWNER_KEY,
      "--operation-id", "op_pp_42", "--resolution", "confirm",
      "--reason", "Address confirmed in PayPal", "--idempotency-key", "pack-resolve-42",
    ],
    workDir,
  );
  assert.equal(resolveOut.status, 0, resolveOut.stderr);
  assert.match(resolveOut.stdout, /Resolved payment operation op_pp_42/);
  const postCall = seen.find((s) => s.method === "POST");
  assert.equal(postCall?.key, "pack-resolve-42");
  assert.deepEqual(JSON.parse(postCall?.body ?? "{}"), { resolution: "confirm", reason: "Address confirmed in PayPal" });
});
