import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { doctor, envNames, formatChecks } from "./doctor.ts";
import type { DoctorOptions } from "./doctor.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const ORG = "00000000-0000-4000-8000-000000000001";
const OWNER_KEY = `cmk_${"o".repeat(43)}`;
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
const runAsync = (args: string[], env: Record<string, string> = {}, cwd?: string) =>
  promisify(execFile)(process.execPath, [cli, ...args], { cwd, env: { PATH: process.env.PATH ?? "", ...env } }).then(
    (r) => ({ status: 0, ...r }),
    (e: { code: number; stdout: string; stderr: string }) => ({ status: e.code, stdout: e.stdout, stderr: e.stderr }),
  );

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "archway-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function serve(t: TestContext, handle: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => handle(req, body, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const json = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

describe("help, version and unknown commands", () => {
  test("--help and -h list every command; --version and -v print the package version", () => {
    for (const flag of ["--help", "-h"]) {
      const out = run(flag);
      assert.equal(out.status, 0);
      for (const usage of [/archway shopify adapt \[app-dir\]/, /archway shopify migrate-theme \[theme-dir\]/, /archway doctor/, /archway app inspect <source>/]) assert.match(out.stdout, usage);
    }
    for (const flag of ["--version", "-v"]) assert.equal(run(flag).stdout, `${version}\n`);
  });

  test("shopify --help lists only the shopify commands", () => {
    for (const args of [["shopify", "--help"], ["shopify", "-h"], ["shopify"]]) {
      const out = run(...args);
      assert.equal(out.status, 0, args.join(" "));
      assert.equal(out.stdout.trim().split("\n").length, 2);
      assert.match(out.stdout, /^Usage: archway shopify adapt/);
      assert.match(out.stdout, /Usage: archway shopify migrate-theme/);
    }
  });

  test("an unknown command or subcommand names itself with the right prefix and exits 1", () => {
    const top = run("nope");
    assert.equal(top.status, 1);
    assert.match(top.stderr, /^archway: unknown command "nope"\n/);
    const sub = run("shopify", "nope");
    assert.equal(sub.status, 1);
    assert.match(sub.stderr, /^archway shopify: unknown command "nope"\nUsage: archway shopify adapt/);
    const app = run("app", "nope");
    assert.match(app.stderr, /^archway app: unknown command "nope"\nUsage: archway app inspect/);
    assert.match(run("doctor", "--bogus").stderr, /^archway doctor: Usage: archway doctor/);
    assert.match(run("app", "inspect").stderr, /^archway app inspect: Usage: archway app inspect/);
    assert.match(run("app", "inspect", "--help").stdout, /^Usage: archway app inspect/);
  });
});

describe("archway doctor", () => {
  const ok = (body: unknown = { ok: true }) => Response.json(body);
  const options = (t: TestContext, over: Partial<DoctorOptions> = {}, routes: Record<string, () => Response> = {}): DoctorOptions & { seen: { url: string; init?: RequestInit }[] } => {
    const seen: { url: string; init?: RequestInit }[] = [];
    return {
      apiUrl: "http://engine.test", adminUrl: "http://admin.test", cwd: tempDir(t), env: {}, nodeVersion: "v26.1.0", seen,
      fetch: async (url, init) => {
        seen.push({ url: String(url), init });
        const route = { "http://engine.test/health": () => ok(), "http://engine.test/ready": () => new Response("", { status: 404 }), "http://admin.test/api/health": () => ok(), ...routes }[String(url)];
        if (!route) throw new Error("connect ECONNREFUSED");
        return route();
      },
      ...over,
    };
  };
  const by = (checks: Awaited<ReturnType<typeof doctor>>) => Object.fromEntries(checks.map((c) => [c.name, c]));

  test("Node 26 passes and older fails; a 404 on /ready is skipped; the admin health is probed", async (t) => {
    const checks = by(await doctor(options(t)));
    assert.equal(checks.node.status, "ok");
    assert.equal(checks["engine /health"].status, "ok");
    assert.equal(checks["engine /ready"].status, "skip");
    assert.equal(checks["admin /api/health"].status, "ok");
    assert.equal(checks[".env"].status, "warn");
    assert.equal(checks["storefront graphql"].status, "skip");
    assert.equal(by(await doctor(options(t, { nodeVersion: "v24.9.0" }))).node.status, "fail");
    const down = by(await doctor(options(t, { adminUrl: "http://down.test" }, { "http://engine.test/ready": () => new Response("", { status: 503 }) })));
    assert.equal(down["engine /ready"].status, "fail");
    assert.match(down["admin /api/health"].detail, /did not answer/);
  });

  test(".env: required and recommended names are checked and no value is ever printed", async (t) => {
    const o = options(t);
    writeFileSync(join(o.cwd, ".env"), "# DATABASE_URL=commented\nexport DATABASE_URL='postgres://u:hunter2@db/x'\nARCHWAY_ADMIN_TOKEN=\"s3cret-token\"\nARCHWAY_ADMIN_TOKEN_ORG=\nPORT=4318\n");
    const checks = await doctor(o);
    assert.equal(by(checks)[".env"].status, "ok");
    assert.match(by(checks)[".env recommended"].detail, /ARCHWAY_ADMIN_TOKEN_ORG, ADMIN_SESSION_SECRET/);
    assert.doesNotMatch(JSON.stringify(checks) + formatChecks(checks), /hunter2|s3cret-token|postgres:/);
    writeFileSync(join(o.cwd, ".env"), "DATABASE_URL=\n");
    assert.equal(by(await doctor(o))[".env"].status, "fail");
    assert.deepEqual([...envNames("A=1\n B = x \nC=\nD=''\n#E=1\nexport F=2")], ["A", "B", "F"]);
  });

  test("with ARCHWAY_STOREFRONT_TOKEN set it asks the Storefront API for the shop name and never prints the token", async (t) => {
    const token = "storefront-token-value";
    const o = options(t, { env: { ARCHWAY_STOREFRONT_TOKEN: token } }, { "http://engine.test/api/2026-10/graphql.json": () => ok({ data: { shop: { name: "Archway Demo" } } }) });
    const checks = await doctor(o);
    const sf = by(checks)["storefront graphql"];
    assert.deepEqual([sf.status, sf.detail], ["ok", 'shop "Archway Demo"']);
    const call = o.seen.find((s) => s.url.endsWith("/graphql.json"))!;
    assert.equal(call.init?.method, "POST");
    assert.equal((call.init?.headers as Record<string, string>)["x-shopify-storefront-access-token"], token);
    assert.deepEqual(JSON.parse(String(call.init?.body)), { query: "{ shop { name } }" });
    assert.doesNotMatch(formatChecks(checks), new RegExp(token));
  });

  test("the command prints JSON with --json and exits 0 when nothing fails", async (t) => {
    const url = await serve(t, (req, _body, res) => (req.url === "/health" || req.url === "/api/health" ? json(res, 200, { ok: true }) : json(res, 404, {})));
    const out = await runAsync(["doctor", "--api-url", url, "--admin-url", url, "--json"], {}, tempDir(t));
    assert.equal(out.status, 0, out.stderr);
    const report = JSON.parse(out.stdout) as { ok: boolean; checks: { name: string; status: string }[] };
    assert.equal(report.ok, true);
    assert.deepEqual(report.checks.map((c) => c.status), ["ok", "warn", "ok", "skip", "ok", "skip"]);
    const bad = await runAsync(["doctor", "--api-url", "ftp://x"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /^archway doctor: --api-url must be an HTTP or HTTPS URL/);
  });
});

describe("archway app inspect", () => {
  const inspection = {
    source: { kind: "github", spec: "northwind/vip-app@v1.0.0", repo: "northwind/vip-app", ref: "v1.0.0" }, pinnedSha: "a".repeat(40),
    manifest: { name: "VIP App", version: "1.0.0" }, warnings: ["uses a beta extension"],
    plan: { installable: true, slug: "vip-app", version: "1.0.0", piiAccess: false, outboundHosts: ["api.vip.example"], resources: ["functions: 1"], blockers: [] },
    artifactSummary: { functions: 1, checkoutBlocks: 1, pixels: 0, metafields: 0, webhooks: 2, scopes: 3 },
  };

  test("posts the source with the owner key and prints a summary, or the engine's answer with --json", async (t) => {
    const seen: { url?: string; auth?: string; body: string }[] = [];
    const url = await serve(t, (req, body, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization, body });
      if (req.headers.authorization !== `Bearer ${OWNER_KEY}`) return json(res, 403, { error: "only an owner" });
      json(res, 200, inspection);
    });
    const out = await runAsync(["app", "inspect", "northwind/vip-app@v1.0.0", "--api-url", url, "--org-id", ORG], { ARCHWAY_ADMIN_KEY: OWNER_KEY });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(seen[0], { url: `/admin/v1/orgs/${ORG}/apps/inspect-source`, auth: `Bearer ${OWNER_KEY}`, body: JSON.stringify({ source: "northwind/vip-app@v1.0.0" }) });
    assert.match(out.stdout, /^VIP App 1\.0\.0 \(vip-app\)\nSource: northwind\/vip-app@v1\.0\.0 @ a{40}\nInstallable: yes\n/);
    assert.match(out.stdout, /Contents: functions 1, checkoutBlocks 1, pixels 0, metafields 0, webhooks 2, scopes 3/);
    assert.match(out.stdout, /Outbound hosts:\n {2}- api\.vip\.example/);
    assert.doesNotMatch(out.stdout, /Blockers/);
    const asJson = await runAsync(["app", "inspect", "northwind/vip-app@v1.0.0", "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY, "--json"], { ARCHWAY_OWNER_KEY: "ignored" });
    assert.deepEqual(JSON.parse(asJson.stdout), inspection);
  });

  test("a refusal, a missing key and a bad org id exit 1 without printing the key", async (t) => {
    const url = await serve(t, (_req, _body, res) => json(res, 403, { error: "only an owner" }));
    const refused = await runAsync(["app", "inspect", "x/y", "--api-url", url, "--org-id", ORG], { ARCHWAY_OWNER_KEY: OWNER_KEY });
    assert.equal(refused.status, 1);
    assert.equal(refused.stderr, "archway app inspect: the engine answered 403: only an owner\n");
    const noKey = await runAsync(["app", "inspect", "x/y", "--api-url", url, "--org-id", ORG]);
    assert.match(noKey.stderr, /Pass --token or set ARCHWAY_ADMIN_KEY or ARCHWAY_OWNER_KEY/);
    const badOrg = await runAsync(["app", "inspect", "x/y", "--api-url", url, "--org-id", "nope"], { ARCHWAY_ADMIN_KEY: OWNER_KEY });
    assert.match(badOrg.stderr, /--org-id must be the Archway shop's UUID/);
    assert.ok(![refused, noKey, badOrg].some((r) => (r.stdout + r.stderr).includes(OWNER_KEY)));
  });
});
