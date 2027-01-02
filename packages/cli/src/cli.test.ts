import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { DEMO_STOREFRONT_TOKEN, doctor, formatChecks, parseEnv } from "./doctor.ts";
import type { DoctorOptions } from "./doctor.ts";
import { detectMcpRepoRoot, mcpConfig } from "./mcp-config.ts";
import { formatReconciliationResolution, parseReconciliationResolveResponse } from "./reconciliation.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const repoRelease = (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version;
const ORG = "00000000-0000-4000-8000-000000000001";
const ORG2 = "11111111-2222-4333-8444-555555555555";
const fixtures = new URL("../../../fixtures/", import.meta.url);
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
      for (const usage of [
        /archway shopify adapt \[app-dir\]/,
        /archway shopify migrate-theme \[theme-dir\]/,
        /archway doctor/,
        /archway app inspect <source>/,
        /archway mcp config/,
        /archway payments reconciliation list/,
        /archway payments reconciliation resolve/,
      ]) {
        assert.match(out.stdout, usage);
      }
    }
    for (const flag of ["--version", "-v"]) assert.equal(run(flag).stdout, `${version}\n`);
  });

  test("shopify --help lists only the shopify commands with descriptions", () => {
    for (const args of [["shopify", "--help"], ["shopify", "-h"], ["shopify"]]) {
      const out = run(...args);
      assert.equal(out.status, 0, args.join(" "));
      assert.match(out.stdout, /^Usage: archway shopify adapt/);
      assert.match(out.stdout, /Usage: archway shopify migrate-theme/);
      assert.doesNotMatch(out.stdout, /Usage: archway doctor/);
    }
    const adaptHelp = run("shopify", "adapt", "--help");
    assert.equal(adaptHelp.status, 0, adaptHelp.stderr);
    assert.match(adaptHelp.stdout, /^Usage: archway shopify adapt/);
    assert.match(adaptHelp.stdout, /Options:/);
    assert.match(adaptHelp.stdout, /Examples:\n  archway shopify adapt \.\/my-shopify-app/);
    const examplesSection = adaptHelp.stdout.split("Examples:\n")[1]?.split("\n\n")[0] ?? "";
    assert.doesNotMatch(examplesSection, /<[^>]+>/, "runnable examples must not contain unquoted shell redirections");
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
    assert.match(run("doctor", "--bogus").stderr, /^archway doctor: Unknown option '--bogus'\nUsage: archway doctor/);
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
        const route = {
          "http://engine.test/health": () => ok(), "http://engine.test/ready": () => new Response("", { status: 404 }),
          "http://engine.test/playground": () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }), "http://admin.test/api/health": () => ok(), ...routes,
        }[String(url)];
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
    assert.equal(checks["engine /playground"].status, "ok");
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
    assert.deepEqual([...parseEnv("A=1\n B = x \nC=\nD=''\n#E=1\nexport F=2").keys()], ["A", "B", "F"]);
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

  test("a Docker Compose .env (the two Postgres passwords) passes as well as a host DATABASE_URL, and the mode is named", async (t) => {
    const o = options(t);
    const write = (text: string) => writeFileSync(join(o.cwd, ".env"), text);
    const env = async () => by(await doctor(o))[".env"];
    write("POSTGRES_PASSWORD=aa11\nPOSTGRES_APP_PASSWORD=bb22\nARCHWAY_ADMIN_TOKEN=cc\nADMIN_SESSION_SECRET=dd\nARCHWAY_ADMIN_TOKEN_ORG=" + ORG + "\n");
    assert.deepEqual(await env(), { name: ".env", status: "ok", detail: "Docker Compose mode: POSTGRES_PASSWORD and POSTGRES_APP_PASSWORD set" });
    assert.equal(by(await doctor(o))[".env recommended"], undefined, "the quickstart's .env sets every recommended name");
    write("DATABASE_URL=postgres://u:p@db/x\n");
    assert.deepEqual(await env(), { name: ".env", status: "ok", detail: "host Node mode: DATABASE_URL set" });
    write("DATABASE_URL=postgres://u:p@db/x\nPOSTGRES_PASSWORD=a\nPOSTGRES_APP_PASSWORD=b\n");
    assert.match((await env()).detail, /^Docker Compose mode: .*; host Node mode: DATABASE_URL set$/);
    write("POSTGRES_PASSWORD=a\nPOSTGRES_APP_PASSWORD=\n");
    const half = await env();
    assert.equal(half.status, "fail");
    assert.match(half.detail, /POSTGRES_PASSWORD and POSTGRES_APP_PASSWORD .*\.\/scripts\/quickstart\.sh.*DATABASE_URL/);
    assert.doesNotMatch(JSON.stringify(await doctor(o)), /aa11|bb22|postgres:/);
  });

  test(".env values: an inline comment is not a value, quotes keep a #, and a # inside a word is part of it", async (t) => {
    const o = options(t);
    writeFileSync(join(o.cwd, ".env"), "DATABASE_URL= # unset\n");
    assert.equal(by(await doctor(o))[".env"].status, "fail");
    writeFileSync(join(o.cwd, ".env"), "POSTGRES_PASSWORD=\"\" # empty\nPOSTGRES_APP_PASSWORD=x\nDATABASE_URL=#nothing\n");
    assert.equal(by(await doctor(o))[".env"].status, "fail");
    const values = parseEnv([
      "A=val#notcomment", "B=val # comment", 'C="a#b" # c', "D='x # y'", "E=   # only a comment", 'F=""', "G='' #", "H=\tspaced\t", "export I=1 #x", "J=1", "J=",
    ].join("\n"));
    assert.deepEqual(Object.fromEntries(values), { A: "val#notcomment", B: "val", C: "a#b", D: "x # y", H: "spaced", I: "1" });
  });

  test("without a .env it recommends the quickstart", async (t) => {
    const env = by(await doctor(options(t)))[".env"];
    assert.equal(env.status, "warn");
    assert.match(env.detail, /run \.\/scripts\/quickstart\.sh/);
    assert.doesNotMatch(env.detail, /\.env\.example/);
  });

  test("the engine and admin URLs come from a flag, then ARCHWAY_API_URL or ADMIN_BASE_URL, then COMMERCE_PORT and ADMIN_PORT from the shell or .env", async (t) => {
    const urls = async (over: Partial<DoctorOptions>, dotenv?: string) => {
      const o = options(t, { apiUrl: undefined, adminUrl: undefined, ...over });
      if (dotenv !== undefined) writeFileSync(join(o.cwd, ".env"), dotenv);
      await doctor(o);
      return [...new Set(o.seen.map((s) => new URL(s.url).origin))].sort();
    };
    assert.deepEqual(await urls({}), ["http://127.0.0.1:3713", "http://127.0.0.1:4318"]);
    assert.deepEqual(await urls({}, "COMMERCE_PORT=5318 # engine\nADMIN_PORT='5713'\n"), ["http://127.0.0.1:5318", "http://127.0.0.1:5713"]);
    assert.deepEqual(await urls({ env: { COMMERCE_PORT: "6318" } }, "COMMERCE_PORT=5318\nADMIN_PORT=5713\n"), ["http://127.0.0.1:5713", "http://127.0.0.1:6318"]);
    assert.deepEqual(await urls({ env: { ARCHWAY_API_URL: "http://api.test/", ADMIN_BASE_URL: "http://adm.test" } }, "COMMERCE_PORT=5318\n"), ["http://adm.test", "http://api.test"]);
    assert.deepEqual(await urls({ apiUrl: "http://flag.test", adminUrl: "http://flag-admin.test", env: { ARCHWAY_API_URL: "http://api.test" } }, "COMMERCE_PORT=5318\n"), ["http://flag-admin.test", "http://flag.test"]);
    await assert.rejects(urls({}, "COMMERCE_PORT=http\n"), /COMMERCE_PORT must be a port from 1 to 65535/);
    await assert.rejects(urls({ env: { ARCHWAY_API_URL: "ftp://x" } }), /ARCHWAY_API_URL must be an HTTP or HTTPS URL/);
  });

  test("/playground is probed outside production and skipped when NODE_ENV is production without ARCHWAY_ENABLE_PLAYGROUND=1", async (t) => {
    const o = options(t);
    writeFileSync(join(o.cwd, ".env"), "NODE_ENV=production\n");
    const prod = by(await doctor(o))["engine /playground"];
    assert.equal(prod.status, "skip");
    assert.match(prod.detail, /ARCHWAY_ENABLE_PLAYGROUND=1/);
    assert.ok(!o.seen.some((s) => s.url.endsWith("/playground")));
    writeFileSync(join(o.cwd, ".env"), "NODE_ENV=production\nARCHWAY_ENABLE_PLAYGROUND=1\n");
    assert.equal(by(await doctor(o))["engine /playground"].status, "ok");
    const missing = by(await doctor(options(t, {}, { "http://engine.test/playground": () => new Response("", { status: 404 }) })))["engine /playground"];
    assert.equal(missing.status, "skip");
  });

  test("--demo asks the seeded demo shop for its name with the public demo token; without it the check says how", async (t) => {
    const plain = by(await doctor(options(t)))["storefront graphql"];
    assert.equal(plain.status, "skip");
    assert.match(plain.detail, /--demo/);
    const o = options(t, { demo: true, env: { ARCHWAY_STOREFRONT_TOKEN: "own-token" } }, { "http://engine.test/api/2026-10/graphql.json": () => ok({ data: { shop: { name: "Archway Demo" } } }) });
    const demo = by(await doctor(o))["storefront graphql"];
    assert.deepEqual([demo.status, demo.detail], ["ok", 'shop "Archway Demo" (demo token)']);
    const call = o.seen.find((s) => s.url.endsWith("/graphql.json"))!;
    assert.equal((call.init?.headers as Record<string, string>)["x-shopify-storefront-access-token"], "prototype-not-a-secret");
    assert.equal(DEMO_STOREFRONT_TOKEN, "prototype-not-a-secret");
    const unseeded = by(await doctor(options(t, { demo: true }, { "http://engine.test/api/2026-10/graphql.json": () => ok({ data: { shop: null } }) })))["storefront graphql"];
    assert.equal(unseeded.status, "fail");
    assert.match(unseeded.detail, /seeded/);
  });

  test("after the quickstart (a Compose .env with host ports) the command exits 0 with only --demo and zero warnings when /.well-known/ucp is 404", async (t) => {
    const seen: { url?: string; token?: string }[] = [];
    const url = await serve(t, (req, _body, res) => {
      seen.push({ url: req.url, token: req.headers["x-shopify-storefront-access-token"] as string | undefined });
      if (req.url === "/health" || req.url === "/api/health") return json(res, 200, { ok: true });
      if (req.url === "/ready") return res.writeHead(200, { "content-type": "application/json", "x-archway-version": repoRelease }).end(JSON.stringify({ ok: true }));
      if (req.url === "/") return res.writeHead(200, { "content-type": "application/json", "x-archway-version": repoRelease }).end(JSON.stringify({ service: "archway-commerce", version: repoRelease, apiVersion: "2026-10" }));
      if (req.url === "/playground") return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
      if (req.url === "/api/2026-10/graphql.json") return json(res, 200, { data: { shop: { name: "Archway Demo" } } });
      json(res, 404, {});
    });
    const port = new URL(url).port;
    const dir = tempDir(t);
    writeFileSync(join(dir, ".env"), `POSTGRES_PASSWORD=a\nPOSTGRES_APP_PASSWORD=b\nARCHWAY_ADMIN_TOKEN=c\nADMIN_SESSION_SECRET=d\nARCHWAY_ADMIN_TOKEN_ORG=${ORG}\nCOMMERCE_PORT=${port}\nADMIN_PORT=${port}\n`);
    const out = await runAsync(["doctor", "--demo"], {}, dir);
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, /^ok +\.env +Docker Compose mode/m);
    assert.match(out.stdout, new RegExp(`ok +engine /ready +http://127\\.0\\.0\\.1:${port}/ready answered 200`));
    assert.match(out.stdout, /ok +storefront graphql +shop "Archway Demo" \(demo token\)/);
    assert.match(out.stdout, new RegExp(`ok +engine / image version +serves /ready, /playground at API 2026-10; engine ${repoRelease.replaceAll(".", "\\.")}`));
    assert.doesNotMatch(out.stdout, /^warn\b/m);
    assert.deepEqual(seen.map((s) => s.url).sort(), ["/", "/api/2026-10/graphql.json", "/api/health", "/health", "/playground", "/ready"]);
  });

  test("the command prints JSON with --json and exits 0 when nothing fails", async (t) => {
    const served = new Set(["/health", "/api/health", "/ready", "/playground", "/"]);
    const url = await serve(t, (req, _body, res) => {
      if (!served.has(req.url ?? "")) return json(res, 404, {});
      if (req.url === "/") return res.writeHead(200, { "content-type": "application/json", "x-archway-version": repoRelease }).end(JSON.stringify({ service: "archway-commerce", version: repoRelease, apiVersion: "2026-10" }));
      return json(res, 200, { ok: true });
    });
    const out = await runAsync(["doctor", "--api-url", url, "--admin-url", url, "--json"], {}, tempDir(t));
    assert.equal(out.status, 0, out.stderr);
    const report = JSON.parse(out.stdout) as { ok: boolean; checks: { name: string; status: string }[] };
    assert.equal(report.ok, true);
    assert.deepEqual(report.checks.map((c) => c.status), ["ok", "warn", "ok", "ok", "ok", "ok", "ok", "skip"]);
    served.delete("/ready");
    served.delete("/playground");
    const stale = await runAsync(["doctor", "--api-url", url, "--admin-url", url, "--json"], {}, tempDir(t));
    assert.equal(stale.status, 1, "an engine without /ready and /playground is an old image");
    assert.equal((JSON.parse(stale.stdout) as { ok: boolean }).ok, false);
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

  test("--api-url and --org-id default to ARCHWAY_API_URL and ARCHWAY_ORG_ID, then ARCHWAY_ADMIN_TOKEN_ORG; flags win; ARCHWAY_OWNER_KEY is read first", async (t) => {
    const seen: { url?: string; auth?: string }[] = [];
    const url = await serve(t, (req, _body, res) => { seen.push({ url: req.url, auth: req.headers.authorization }); json(res, 200, inspection); });
    const other = await serve(t, (_req, _body, res) => json(res, 500, { error: "wrong engine" }));
    const inspect = (args: string[], env: Record<string, string>) => runAsync(["app", "inspect", "x/y", ...args], env);
    const last = () => seen.at(-1)!;
    assert.equal((await inspect([], { ARCHWAY_API_URL: url, ARCHWAY_ADMIN_TOKEN_ORG: ORG2, ARCHWAY_ADMIN_KEY: OWNER_KEY })).status, 0);
    assert.deepEqual(last(), { url: `/admin/v1/orgs/${ORG2}/apps/inspect-source`, auth: `Bearer ${OWNER_KEY}` });
    assert.equal((await inspect([], { ARCHWAY_API_URL: url, ARCHWAY_ORG_ID: ORG, ARCHWAY_ADMIN_TOKEN_ORG: ORG2, ARCHWAY_OWNER_KEY: "owner", ARCHWAY_ADMIN_KEY: "admin" })).status, 0);
    assert.deepEqual(last(), { url: `/admin/v1/orgs/${ORG}/apps/inspect-source`, auth: "Bearer owner" });
    assert.equal((await inspect(["--api-url", url, "--org-id", ORG2], { ARCHWAY_API_URL: other, ARCHWAY_ORG_ID: ORG, ARCHWAY_ADMIN_TOKEN: "break-glass" })).status, 0);
    assert.deepEqual(last(), { url: `/admin/v1/orgs/${ORG2}/apps/inspect-source`, auth: "Bearer break-glass" });
    assert.equal((await inspect([], { ARCHWAY_API_URL: url, ARCHWAY_OWNER_KEY: "owner" })).status, 0);
    assert.equal(last().url, `/admin/v1/orgs/${ORG}/apps/inspect-source`, "the demo shop when no org is configured");
  });

  test("a refusal, a missing key and a bad org id exit 1 without printing the key", async (t) => {
    const url = await serve(t, (_req, _body, res) => json(res, 403, { error: "only an owner" }));
    const refused = await runAsync(["app", "inspect", "x/y", "--api-url", url, "--org-id", ORG], { ARCHWAY_OWNER_KEY: OWNER_KEY });
    assert.equal(refused.status, 1);
    assert.equal(refused.stderr, "archway app inspect: the engine answered 403: only an owner\n");
    const noKey = await runAsync(["app", "inspect", "x/y", "--api-url", url, "--org-id", ORG]);
    assert.match(noKey.stderr, /Pass --token or set ARCHWAY_OWNER_KEY \(or ARCHWAY_ADMIN_KEY or ARCHWAY_ADMIN_TOKEN\)/);
    const badOrg = await runAsync(["app", "inspect", "x/y", "--api-url", url, "--org-id", "nope"], { ARCHWAY_ADMIN_KEY: OWNER_KEY });
    assert.match(badOrg.stderr, /--org-id must be the Archway shop's UUID/);
    assert.ok(![refused, noKey, badOrg].some((r) => (r.stdout + r.stderr).includes(OWNER_KEY)));
  });
});

describe("--api-url is an alias for --api-base-url on the Shopify commands", () => {
  test("shopify adapt works with zero flags (offline defaults), emits ARCHWAY_OWNER_KEY for writes, and validates --api-url alias", (t) => {
    const dir = tempDir(t);
    const app = fileURLToPath(new URL("shopify-adapt/catalog-sync/", fixtures));
    const out = run("shopify", "adapt", app, "--api-url", "http://127.0.0.1:4776/", "--org-id", ORG, "--output", join(dir, "a.json"));
    assert.equal(out.status, 0, out.stderr);
    const parsedA = JSON.parse(readFileSync(join(dir, "a.json"), "utf8")) as {
      apiBaseUrl: string;
      adminApi: { tokenEnv: string };
      adminGraphql: { tokenEnv: string } | null;
      writeTokenGuidance?: string;
    };
    assert.equal(parsedA.apiBaseUrl, "http://127.0.0.1:4776");
    assert.equal(parsedA.adminApi.tokenEnv, "ARCHWAY_OWNER_KEY");
    assert.equal(parsedA.adminGraphql?.tokenEnv, "ARCHWAY_OWNER_KEY");
    assert.match(parsedA.writeTokenGuidance ?? "", /ARCHWAY_OWNER_KEY/);

    // Zero mandatory flags: defaults to http://127.0.0.1:4318 and demo org UUID.
    const defaultOutPath = join(dir, "default.json");
    const zeroFlags = run("shopify", "adapt", app, "--output", defaultOutPath);
    assert.equal(zeroFlags.status, 0, zeroFlags.stderr);
    const parsedDefault = JSON.parse(readFileSync(defaultOutPath, "utf8")) as { apiBaseUrl: string; orgId: string };
    assert.equal(parsedDefault.apiBaseUrl, "http://127.0.0.1:4318");
    assert.equal(parsedDefault.orgId, ORG);

    // Read-only app keeps ARCHWAY_ADMIN_TOKEN.
    const roApp = join(dir, "ro-app");
    mkdirSync(roApp, { recursive: true });
    writeFileSync(join(roApp, "shopify.app.toml"), 'name = "RO"\n[access_scopes]\nscopes = "read_products"\n');
    const roOutPath = join(dir, "ro.json");
    const ro = run("shopify", "adapt", roApp, "--output", roOutPath);
    assert.equal(ro.status, 0, ro.stderr);
    const parsedRo = JSON.parse(readFileSync(roOutPath, "utf8")) as {
      adminApi: { tokenEnv: string };
      adminGraphql: { tokenEnv: string } | null;
      writeTokenGuidance?: string;
    };
    assert.equal(parsedRo.adminApi.tokenEnv, "ARCHWAY_ADMIN_TOKEN");
    assert.equal(parsedRo.adminGraphql?.tokenEnv, "ARCHWAY_ADMIN_TOKEN");
    assert.equal(parsedRo.writeTokenGuidance, undefined);

    const both = run("shopify", "adapt", app, "--api-url", "http://a.test", "--api-base-url", "http://b.test", "--org-id", ORG, "--output", join(dir, "b.json"));
    assert.equal(both.status, 1);
    assert.match(both.stderr, /Pass --api-base-url or --api-url, not both/);
    assert.match(run("shopify", "adapt", app, "--api-url", "ftp://x", "--org-id", ORG).stderr, /--api-url must be an HTTP or HTTPS URL/);
  });

  test("shopify migrate-theme puts the alias's URL in the plan", (t) => {
    const dir = tempDir(t);
    const theme = fileURLToPath(new URL("shopify-theme-minimal/", fixtures));
    const out = run("shopify", "migrate-theme", theme, "--target", "astro", "--out", join(dir, "plan"), "--api-url", "http://127.0.0.1:4776", "--org-id", ORG);
    assert.equal(out.status, 0, out.stderr);
    assert.match(readFileSync(join(dir, "plan", "theme-migration-plan.json"), "utf8"), /"apiBaseUrl": "http:\/\/127\.0\.0\.1:4776"/);
  });
});

describe("archway payments reconciliation", () => {
  test("help works for payments, payments reconciliation, list, and resolve", () => {
    for (const args of [["payments", "--help"], ["payments", "reconciliation", "--help"], ["payments", "reconciliation"]]) {
      const out = run(...args);
      assert.equal(out.status, 0, args.join(" "));
      assert.match(out.stdout, /archway payments reconciliation list/);
      assert.match(out.stdout, /archway payments reconciliation resolve/);
    }
    assert.match(run("payments", "reconciliation", "list", "--help").stdout, /^Usage: archway payments reconciliation list/);
    assert.match(run("payments", "reconciliation", "resolve", "--help").stdout, /^Usage: archway payments reconciliation resolve/);
    const bad = run("payments", "reconciliation", "nope");
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /^archway payments reconciliation: unknown command "nope"/);
  });

  test("list fetches unresolved operations with candidates and formats human or JSON output", async (t) => {
    const seen: { method?: string; url?: string; auth?: string }[] = [];
    const payload = {
      items: [
        {
          operationId: "op_bt_1",
          provider: "braintree",
          kind: "refund",
          state: "needs_manual_resolution",
          reason: "ambiguous_refund_manual_review",
          orderId: "00000000-0000-4000-8000-000000001042",
          orderNumber: 1042,
          checkoutId: "00000000-0000-4000-8000-000000002042",
          providerOperationId: "bt_parent_9",
          amountMinor: "2500",
          currency: "USD",
          candidates: [
            { id: "bt_ref_1", status: "settled", amountMinor: "2500", currency: "USD", createdAt: "2026-04-01T10:00:00Z", correlationTag: "rf_abc123" },
            { id: "bt_ref_2", status: "submitted_for_settlement", amountMinor: "2500", currency: "USD", createdAt: null, correlationTag: null },
          ],
          createdAt: "2026-04-01T09:58:00.000Z",
          updatedAt: "2026-04-01T10:00:00.000Z",
        },
        {
          operationId: "op_pp_2",
          provider: "paypal",
          kind: "confirm",
          state: "reconciling",
          reason: "paypal_post_capture_shipping_address_mismatch",
          orderId: null,
          orderNumber: null,
          checkoutId: "00000000-0000-4000-8000-000000003042",
          providerOperationId: "CAP-55",
          amountMinor: null,
          currency: null,
          candidates: [],
          createdAt: "2026-04-01T10:01:00.000Z",
          updatedAt: "2026-04-01T10:02:00.000Z",
        },
      ],
      counts: {
        total: 2,
        reconciling: 1,
        needsManualResolution: 1,
        unknown: 0,
      },
    };
    const url = await serve(t, (req, _body, res) => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      if (req.headers.authorization !== `Bearer ${OWNER_KEY}`) return json(res, 403, { error: "forbidden" });
      json(res, 200, payload);
    });
    const out = await runAsync(["payments", "reconciliation", "list", "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY]);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(seen[0], { method: "GET", url: `/admin/v1/orgs/${ORG}/payments/reconciliation`, auth: `Bearer ${OWNER_KEY}` });
    assert.match(out.stdout, /Unresolved payment operations \(2\):/);
    assert.match(out.stdout, /- op_bt_1 \[braintree\/refund\] state=needs_manual_resolution amount=25\.00 USD \(2500 minor\)/);
    assert.match(out.stdout, /order=#1042 orderId=00000000-0000-4000-8000-000000001042 checkout=00000000-0000-4000-8000-000000002042 ref=bt_parent_9/);
    assert.match(out.stdout, /candidates \(2\):/);
    assert.match(out.stdout, /\* bt_ref_1 status=settled amount=25\.00 USD \(2500 minor\) at=2026-04-01T10:00:00Z tag=rf_abc123/);
    assert.match(out.stdout, /\* bt_ref_2 status=submitted_for_settlement amount=25\.00 USD \(2500 minor\)\n/);
    assert.match(out.stdout, /- op_pp_2 \[paypal\/confirm\] state=reconciling\n/);
    assert.match(out.stdout, /checkout=00000000-0000-4000-8000-000000003042 ref=CAP-55/);
    assert.doesNotMatch(out.stdout, /\[paypal\/operation\]|at=null|tag=null|amount=null/);
    assert.ok(!out.stdout.includes(OWNER_KEY));

    const asJson = await runAsync(["payments", "reconciliation", "list", "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY, "--json"]);
    assert.equal(asJson.status, 0, asJson.stderr);
    assert.deepEqual(JSON.parse(asJson.stdout), payload);
  });

  test("resolve posts to /payments/reconciliation/:operationId/resolve with Idempotency-Key and validates arguments", async (t) => {
    const seen: { method?: string; url?: string; auth?: string; key?: string; body: string }[] = [];
    const url = await serve(t, (req, body, res) => {
      seen.push({
        method: req.method, url: req.url, auth: req.headers.authorization,
        key: req.headers["idempotency-key"] as string | undefined, body,
      });
      json(res, 200, {
        ok: true,
        operationId: "op_bt_1",
        provider: "braintree",
        resolution: "bind_candidate",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
        providerReferenceId: "bt_ref_1",
        resolvedBy: "person:owner-1",
        resolvedAt: "2026-04-01T10:05:00.000Z",
      });
    });

    const resolved = await runAsync([
      "payments", "reconciliation", "resolve",
      "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
      "--operation-id", "op_bt_1", "--resolution", "bind_candidate",
      "--provider-reference-id", "bt_ref_1", "--reason", "Matched merchant settlement report",
      "--idempotency-key", "reconcile-op-bt-1",
    ]);
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.deepEqual(seen[0], {
      method: "POST",
      url: `/admin/v1/orgs/${ORG}/payments/reconciliation/op_bt_1/resolve`,
      auth: `Bearer ${OWNER_KEY}`,
      key: "reconcile-op-bt-1",
      body: JSON.stringify({ resolution: "bind_candidate", reason: "Matched merchant settlement report", providerReferenceId: "bt_ref_1" }),
    });
    assert.match(resolved.stdout, /^Resolved payment operation op_bt_1/m);
    assert.match(resolved.stdout, /Resolution: bind_candidate/);
    assert.match(resolved.stdout, /Resolution status: resolved/);
    assert.match(resolved.stdout, /Resolved: yes/);
    assert.match(resolved.stdout, /Provider status: settled/);
    assert.match(resolved.stdout, /Next due at: none/);
    assert.match(resolved.stdout, /Provider reference: bt_ref_1/);
    assert.match(resolved.stdout, /Idempotency key: reconcile-op-bt-1/);
    assert.ok(!resolved.stdout.includes(OWNER_KEY));

    const missingRef = await runAsync([
      "payments", "reconciliation", "resolve",
      "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
      "--operation-id", "op_bt_1", "--resolution", "bind_candidate", "--reason", "missing ref",
    ]);
    assert.equal(missingRef.status, 1);
    assert.match(missingRef.stderr, /--provider-reference-id is required when --resolution is bind_candidate/);

    const badRes = await runAsync([
      "payments", "reconciliation", "resolve",
      "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
      "--operation-id", "op_bt_1", "--resolution", "invalid_action", "--reason", "test",
    ]);
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /--resolution must be one of confirm, refund_or_void, bind_candidate, mark_failed/);

    const failUrl = await serve(t, (_req, _body, res) => json(res, 503, { error: "engine overloaded" }));
    const retryable = await runAsync([
      "payments", "reconciliation", "resolve",
      "--api-url", failUrl, "--org-id", ORG, "--token", OWNER_KEY,
      "--operation-id", "op_bt_1", "--resolution", "confirm", "--reason", "Verified in PayPal",
      "--idempotency-key", "retry-key-7",
    ]);
    assert.equal(retryable.status, 1);
    assert.match(retryable.stderr, /503: engine overloaded/);
    assert.match(retryable.stderr, /Retry with --idempotency-key retry-key-7/);
    assert.ok(!retryable.stderr.includes(OWNER_KEY));
  });

  test("resolve requires --token or ARCHWAY_OWNER_KEY and refuses to fall back to read-only ARCHWAY_ADMIN_TOKEN while list still accepts it", async (t) => {
    const seenAuth: (string | undefined)[] = [];
    const url = await serve(t, (req, _body, res) => {
      seenAuth.push(req.headers.authorization);
      if (req.method === "GET") return json(res, 200, { items: [], counts: { total: 0, reconciling: 0, needsManualResolution: 0, unknown: 0 } });
      json(res, 200, {
        ok: true,
        operationId: "op_1",
        provider: "stripe",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "paid",
        nextDueAt: null,
      });
    });

    const listWithReadToken = await runAsync(
      ["payments", "reconciliation", "list", "--api-url", url, "--org-id", ORG],
      { ARCHWAY_ADMIN_TOKEN: "read-only-token" },
    );
    assert.equal(listWithReadToken.status, 0, listWithReadToken.stderr);
    assert.equal(seenAuth.at(-1), "Bearer read-only-token");

    const resolveWithReadToken = await runAsync(
      ["payments", "reconciliation", "resolve", "--api-url", url, "--org-id", ORG, "--operation-id", "op_1", "--resolution", "confirm", "--reason", "check"],
      { ARCHWAY_ADMIN_TOKEN: "read-only-token" },
    );
    assert.equal(resolveWithReadToken.status, 1);
    assert.match(resolveWithReadToken.stderr, /ARCHWAY_OWNER_KEY/);
    assert.match(resolveWithReadToken.stderr, /ARCHWAY_ADMIN_TOKEN/);
    assert.equal(seenAuth.length, 1, "resolve must not send a request when only ARCHWAY_ADMIN_TOKEN is set");

    const resolveMissing = await runAsync(
      ["payments", "reconciliation", "resolve", "--api-url", url, "--org-id", ORG, "--operation-id", "op_1", "--resolution", "confirm", "--reason", "check"],
      {},
    );
    assert.equal(resolveMissing.status, 1);
    assert.match(resolveMissing.stderr, /ARCHWAY_OWNER_KEY/);

    const resolveWithOwnerKey = await runAsync(
      ["payments", "reconciliation", "resolve", "--api-url", url, "--org-id", ORG, "--operation-id", "op_1", "--resolution", "confirm", "--reason", "check"],
      { ARCHWAY_OWNER_KEY: OWNER_KEY },
    );
    assert.equal(resolveWithOwnerKey.status, 0, resolveWithOwnerKey.stderr);
    assert.equal(seenAuth.at(-1), `Bearer ${OWNER_KEY}`);
  });

  test("list forwards --provider, --state, --limit, --cursor and renders unsettledConfirmed, workerHealth, and nextCursor", async (t) => {
    const seenUrls: string[] = [];
    const url = await serve(t, (req, _body, res) => {
      seenUrls.push(req.url ?? "");
      json(res, 200, {
        items: [
          {
            operationId: "op_pp_9",
            provider: "paypal",
            kind: "refund",
            state: "reconciling",
            reason: "pending_refund_settlement",
            providerOperationId: "PP-REF-9",
            amountMinor: "1200",
            currency: "USD",
            candidates: [],
          },
        ],
        counts: {
          total: 5,
          reconciling: 3,
          needsManualResolution: 1,
          unknown: 1,
          unsettledConfirmed: 2,
        },
        workerHealth: {
          backlogCount: 5,
          oldestUnresolvedAt: "2026-04-01T08:00:00.000Z",
        },
        nextCursor: "eyJyIjoxLCJ1IjoiMjAyNi0wNC0wMVQwODowMDowMC4wMDBaIiwicyI6Im9wX3BwXzkifQ",
      });
    });

    const out = await runAsync([
      "payments", "reconciliation", "list",
      "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
      "--provider", "paypal", "--state", "reconciling", "--limit", "25", "--cursor", "cur_prev_1",
    ]);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(
      seenUrls[0],
      `/admin/v1/orgs/${ORG}/payments/reconciliation?provider=paypal&state=reconciling&limit=25&cursor=cur_prev_1`,
    );
    assert.match(out.stdout, /Counts: total=5 reconciling=3 needs_manual_resolution=1 unknown=1 unsettled_confirmed=2/);
    assert.match(out.stdout, /Worker health: backlogCount=5 oldestUnresolvedAt=2026-04-01T08:00:00\.000Z/);
    assert.match(out.stdout, /Next cursor: eyJyIjoxLCJ1IjoiMjAyNi0wNC0wMVQwODowMDowMC4wMDBaIiwicyI6Im9wX3BwXzkifQ/);

    const badProvider = await runAsync([
      "payments", "reconciliation", "list",
      "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
      "--provider", "bogus",
    ]);
    assert.equal(badProvider.status, 1);
    assert.match(badProvider.stderr, /--provider must be one of/);

    const badState = await runAsync([
      "payments", "reconciliation", "list",
      "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
      "--state", "resolved",
    ]);
    assert.equal(badState.status, 1);
    assert.match(badState.stderr, /--state must be one of/);

    const badLimit = await runAsync([
      "payments", "reconciliation", "list",
      "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
      "--limit", "201",
    ]);
    assert.equal(badLimit.status, 1);
    assert.match(badLimit.stderr, /--limit must be an integer between 1 and 200/);
  });

  test("resolve distinguishes HTTP 202 pending_approval and every wire resolutionStatus, showing providerStatus and nextDueAt without false resolved headings", async (t) => {
    let payload: { status: number; body: Record<string, unknown> } = { status: 202, body: {} };
    const url = await serve(t, (_req, _body, res) => json(res, payload.status, payload.body));

    payload = {
      status: 202,
      body: {
        status: "pending_approval",
        requestId: "apr_req_777",
        level: 2,
        reason: "requires second owner",
        approvals: `/admin/v1/orgs/${ORG}/approvals/apr_req_777`,
      },
    };
    const approvalOut = await runAsync([
      "payments", "reconciliation", "resolve",
      "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
      "--operation-id", "op_pp_77", "--resolution", "refund_or_void",
      "--reason", "Reverse mismatch", "--idempotency-key", "recon-apr-1",
    ]);
    assert.equal(approvalOut.status, 0, approvalOut.stderr);
    assert.match(approvalOut.stdout, /Approval required for payment operation op_pp_77/);
    assert.match(approvalOut.stdout, /Approval ID: apr_req_777/);
    assert.doesNotMatch(approvalOut.stdout, /^Resolved payment operation/m);

    const nonResolvedCases: {
      resolutionStatus:
        | "ownership_bound_pending"
        | "provider_pending"
        | "provider_failed"
        | "local_settlement_pending"
        | "checkout_release_pending";
      state: "confirmed" | "refused" | "reconciling" | "needs_manual_resolution";
      providerStatus: string | null;
      nextDueAt: string | null;
      checkoutReleased?: boolean;
      expectedHeading: RegExp;
    }[] = [
      {
        resolutionStatus: "ownership_bound_pending",
        state: "reconciling",
        providerStatus: "PENDING",
        nextDueAt: "2026-04-01T10:15:00.000Z",
        expectedHeading: /^Ownership bound for payment operation op_pp_77: provider settlement pending$/m,
      },
      {
        resolutionStatus: "provider_pending",
        state: "reconciling",
        providerStatus: "SUBMITTED_FOR_SETTLEMENT",
        nextDueAt: "2026-04-01T10:20:00.000Z",
        expectedHeading: /^Reconciling payment operation op_pp_77: provider settlement pending$/m,
      },
      {
        resolutionStatus: "provider_failed",
        state: "needs_manual_resolution",
        providerStatus: "FAILED",
        nextDueAt: null,
        expectedHeading: /^Provider failed for payment operation op_pp_77: manual follow-up required$/m,
      },
      {
        resolutionStatus: "local_settlement_pending",
        state: "reconciling",
        providerStatus: "COMPLETED",
        nextDueAt: "2026-04-01T10:25:00.000Z",
        expectedHeading: /^Reconciling payment operation op_pp_77: local settlement pending$/m,
      },
      {
        resolutionStatus: "local_settlement_pending",
        state: "needs_manual_resolution",
        providerStatus: "COMPLETED",
        nextDueAt: null,
        expectedHeading: /^Reconciling payment operation op_pp_77: local settlement pending$/m,
      },
      {
        resolutionStatus: "checkout_release_pending",
        state: "reconciling",
        providerStatus: "COMPLETED",
        nextDueAt: "2026-04-01T10:30:00.000Z",
        checkoutReleased: false,
        expectedHeading: /^Reconciling payment operation op_pp_77: checkout release pending$/m,
      },
    ];

    for (const c of nonResolvedCases) {
      payload = {
        status: 200,
        body: {
          ok: true,
          operationId: "op_pp_77",
          provider: "paypal",
          resolution: "refund_or_void",
          state: c.state,
          resolutionStatus: c.resolutionStatus,
          resolved: false,
          providerStatus: c.providerStatus,
          nextDueAt: c.nextDueAt,
          ...(c.checkoutReleased !== undefined ? { checkoutReleased: c.checkoutReleased } : {}),
          providerReferenceId: "PP-REF-77",
          resolvedBy: "person:owner-1",
          resolvedAt: "2026-04-01T10:05:00.000Z",
        },
      };
      const out = await runAsync([
        "payments", "reconciliation", "resolve",
        "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
        "--operation-id", "op_pp_77", "--resolution", "refund_or_void",
        "--reason", "Reverse mismatch", "--idempotency-key", `recon-${c.resolutionStatus}`,
      ]);
      assert.equal(out.status, 0, `${c.resolutionStatus}: ${out.stderr}`);
      assert.match(out.stdout, c.expectedHeading, c.resolutionStatus);
      assert.match(out.stdout, new RegExp(`Resolution status: ${c.resolutionStatus}`), c.resolutionStatus);
      assert.match(out.stdout, /Resolved: no/, c.resolutionStatus);
      assert.match(out.stdout, new RegExp(`Provider status: ${c.providerStatus ?? "none"}`), c.resolutionStatus);
      assert.match(out.stdout, new RegExp(`Next due at: ${c.nextDueAt ?? "none"}`), c.resolutionStatus);
      assert.doesNotMatch(out.stdout, /^Resolved payment operation/m, c.resolutionStatus);
    }

    // Confirmed void operations legitimately pair resolution=confirm + state=confirmed + providerStatus=voided.
    const confirmedVoid = parseReconciliationResolveResponse({
      ok: true,
      operationId: "op_void_1",
      provider: "stripe",
      resolution: "confirm",
      state: "confirmed",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "voided",
      nextDueAt: null,
    }, 200);
    assert.equal("resolved" in confirmedVoid && confirmedVoid.resolved, true);
  });

  test("resolve fails closed (exit 1) on HTTP 200 {}, {ok: false}, or missing/contradictory contract fields", async (t) => {
    let body: unknown = {};
    const url = await serve(t, (_req, _body, res) => json(res, 200, body));

    const invalidBodies: [string, unknown][] = [
      ["empty object {}", {}],
      ["ok: false", { ok: false }],
      ["ok: false with error", { ok: false, error: "still pending at provider" }],
      ["missing resolutionStatus and resolved", { ok: true, operationId: "op_1", resolution: "confirm", state: "confirmed" }],
      ["missing nextDueAt and providerStatus", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
      }],
      ["contradictory resolved=true with provider_pending", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "provider_pending",
        resolved: true,
        providerStatus: "PENDING",
        nextDueAt: "2026-04-01T10:15:00.000Z",
      }],
      ["contradictory resolved=false with resolutionStatus=resolved", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: false,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with non-null nextDueAt", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: "2026-04-01T10:45:00.000Z",
      }],
      ["v5 audit fixture: reconciling + resolved=true + pending + checkoutReleased=false", {
        ok: true,
        operationId: "op_v5",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "pending",
        nextDueAt: null,
        checkoutReleased: false,
      }],
      ["contradictory resolved=true with state=reconciling", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with state=unknown", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "unknown",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with state=sent", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "sent",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with state=pending", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "pending",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with confirm + state=refused", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with refund_or_void + state=confirmed", {
        ok: true,
        operationId: "op_1",
        resolution: "refund_or_void",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "REFUNDED",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with mark_failed + state=confirmed", {
        ok: true,
        operationId: "op_1",
        resolution: "mark_failed",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "FAILED",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=pending", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "pending",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=processing", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "processing",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=submitted_for_settlement", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "submitted_for_settlement",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=settling", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settling",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=unknown", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "unknown",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with checkoutReleased=false", {
        ok: true,
        operationId: "op_1",
        resolution: "refund_or_void",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "REFUNDED",
        nextDueAt: null,
        checkoutReleased: false,
      }],
      ["contradictory resolved=false with checkoutReleased=false and resolutionStatus=resolved", {
        ok: true,
        operationId: "op_1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: false,
        providerStatus: "REFUNDED",
        nextDueAt: null,
        checkoutReleased: false,
      }],
      ["contradictory resolved=true with providerStatus=created", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "CREATED",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=saved", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "saved",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=approved", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "approved",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=payer_action_required", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "payer_action_required",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=requires_payment_method", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "requires_payment_method",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with providerStatus=null", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: null,
        nextDueAt: null,
      }],
      ["contradictory resolved=true with state=confirmed and providerStatus=failed", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "failed",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with state=confirmed and providerStatus=settlement_declined", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settlement_declined",
        nextDueAt: null,
      }],
      ["contradictory resolved=true with state=confirmed and providerStatus=gateway_rejected", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "gateway_rejected",
        nextDueAt: null,
      }],
      ["contradictory checkout_release_pending with checkoutReleased=true", {
        ok: true,
        operationId: "op_1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "checkout_release_pending",
        resolved: false,
        providerStatus: "REFUNDED",
        nextDueAt: "2026-04-01T10:30:00.000Z",
        checkoutReleased: true,
      }],
      ["contradictory checkout_release_pending missing checkoutReleased=false", {
        ok: true,
        operationId: "op_1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "checkout_release_pending",
        resolved: false,
        providerStatus: "REFUNDED",
        nextDueAt: "2026-04-01T10:30:00.000Z",
      }],
      ["contradictory provider_pending with terminal state=confirmed and nextDueAt=null", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "PENDING",
        nextDueAt: null,
      }],
      ["contradictory ownership_bound_pending with nextDueAt=null", {
        ok: true,
        operationId: "op_1",
        resolution: "bind_candidate",
        state: "reconciling",
        resolutionStatus: "ownership_bound_pending",
        resolved: false,
        providerStatus: "PENDING",
        nextDueAt: null,
      }],
      ["contradictory provider_failed with terminal state=refused", {
        ok: true,
        operationId: "op_1",
        resolution: "refund_or_void",
        state: "refused",
        resolutionStatus: "provider_failed",
        resolved: false,
        providerStatus: "FAILED",
        nextDueAt: null,
      }],
      ["contradictory provider_failed with non-null nextDueAt", {
        ok: true,
        operationId: "op_1",
        resolution: "bind_candidate",
        state: "needs_manual_resolution",
        resolutionStatus: "provider_failed",
        resolved: false,
        providerStatus: "FAILED",
        nextDueAt: "2026-04-01T10:30:00.000Z",
      }],
      ["contradictory local_settlement_pending with terminal state=confirmed", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "local_settlement_pending",
        resolved: false,
        providerStatus: "COMPLETED",
        nextDueAt: "2026-04-01T10:25:00.000Z",
      }],
    ];

    for (const [label, candidate] of invalidBodies) {
      body = candidate;
      const human = await runAsync([
        "payments", "reconciliation", "resolve",
        "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
        "--operation-id", "op_1", "--resolution", "confirm",
        "--reason", "verify strict contract", "--idempotency-key", "recon-strict-1",
      ]);
      assert.equal(human.status, 1, `${label} (human)`);
      assert.doesNotMatch(human.stdout, /Resolved payment operation/, `${label} (human)`);
      assert.match(human.stderr, /Retry with --idempotency-key recon-strict-1/, `${label} (human)`);
      if (label.startsWith("contradictory") || label.startsWith("v5 audit fixture")) {
        assert.match(human.stderr, /contradictory reconciliation response/, `${label} (contradiction wording)`);
      }
      assert.ok(!human.stderr.includes(OWNER_KEY), `${label} (secret scrub)`);

      const asJson = await runAsync([
        "payments", "reconciliation", "resolve",
        "--api-url", url, "--org-id", ORG, "--token", OWNER_KEY,
        "--operation-id", "op_1", "--resolution", "confirm",
        "--reason", "verify strict contract", "--idempotency-key", "recon-strict-1", "--json",
      ]);
      assert.equal(asJson.status, 1, `${label} (--json)`);

      assert.throws(
        () => parseReconciliationResolveResponse(candidate, 200),
        Error,
        `${label} (parseReconciliationResolveResponse)`,
      );
      assert.throws(
        () => formatReconciliationResolution({ idempotencyKey: "k", httpStatus: 200, response: candidate as never }, { operationId: "op_1", resolution: "confirm" }),
        Error,
        `${label} (formatReconciliationResolution)`,
      );
    }
  });
});

describe("mcpConfig repo-checkout vs standalone binary modes", () => {
  test("supports explicit repo and binary modes, auto-detection via cwd, and prints honest private-package guidance", () => {
    const repoRoot = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
    const baseOpts = { apiUrl: "http://127.0.0.1:4318", orgId: ORG, toolsets: "core", node: "/usr/local/bin/node" };

    assert.equal(detectMcpRepoRoot(join(repoRoot, "packages", "cli", "src")), repoRoot);

    const binaryAll = mcpConfig({ ...baseOpts, client: "all", mode: "binary", repoRoot });
    assert.match(binaryAll, /@archway-ai\/mcp is currently private and installed from a repo checkout until published to npm/);
    assert.match(binaryAll, /scripts\/quickstart\.sh --mcp/);
    assert.match(binaryAll, /node \/path\/to\/archway-commerce\/packages\/mcp\/src\/cli\.ts --toolsets core/);
    assert.match(binaryAll, /"command": "archway-commerce-mcp"/);

    const repoFromCwd = mcpConfig({ ...baseOpts, client: "cursor", mode: "auto", cwd: join(repoRoot, "packages", "cli") });
    const parsedRepo = JSON.parse(repoFromCwd) as { mcpServers: Record<string, { command: string; args: string[] }> };
    assert.equal(parsedRepo.mcpServers["archway-commerce"].command, "/usr/local/bin/node");
    assert.deepEqual(parsedRepo.mcpServers["archway-commerce"].args, [join(repoRoot, "packages", "mcp", "src", "cli.ts"), "--toolsets", "core"]);

    assert.throws(
      () => mcpConfig({ ...baseOpts, client: "cursor", mode: "repo" }),
      /Repo-checkout mode requires a repoRoot/,
    );
  });

  test("archway mcp config auto-detects repo mode from cwd and honors --mode binary, --mode repo, and --help", async (t) => {
    const help = await runAsync(["mcp", "config", "--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--mode auto\|repo\|binary/);

    const repoRoot = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
    const autoInRepo = await runAsync(["mcp", "config", "--client", "cursor"], {}, join(repoRoot, "packages", "cli"));
    assert.equal(autoInRepo.status, 0, autoInRepo.stderr);
    const parsedAuto = JSON.parse(autoInRepo.stdout) as { mcpServers: Record<string, { command: string; args: string[] }> };
    assert.equal(parsedAuto.mcpServers["archway-commerce"].command, process.execPath);
    assert.deepEqual(parsedAuto.mcpServers["archway-commerce"].args, [join(repoRoot, "packages", "mcp", "src", "cli.ts"), "--toolsets", "core"]);

    // Verify cwd auto-detection resolves a checkout rooted at process.cwd(), not only import.meta.url.
    const fakeRepo = realpathSync(tempDir(t));
    mkdirSync(join(fakeRepo, "packages", "mcp", "src"), { recursive: true });
    writeFileSync(join(fakeRepo, "packages", "mcp", "src", "cli.ts"), "");
    const nested = join(fakeRepo, "sub", "dir");
    mkdirSync(nested, { recursive: true });
    const autoFromCwd = await runAsync(["mcp", "config", "--client", "cursor"], {}, nested);
    assert.equal(autoFromCwd.status, 0, autoFromCwd.stderr);
    const parsedCwd = JSON.parse(autoFromCwd.stdout) as { mcpServers: Record<string, { command: string; args: string[] }> };
    assert.equal(parsedCwd.mcpServers["archway-commerce"].command, process.execPath);
    assert.deepEqual(parsedCwd.mcpServers["archway-commerce"].args, [join(fakeRepo, "packages", "mcp", "src", "cli.ts"), "--toolsets", "core"]);

    const binaryOverride = await runAsync(["mcp", "config", "--client", "cursor", "--mode", "binary"], {}, join(repoRoot, "packages", "cli"));
    assert.equal(binaryOverride.status, 0, binaryOverride.stderr);
    const parsedBinary = JSON.parse(binaryOverride.stdout) as { mcpServers: Record<string, { command: string; args: string[] }> };
    assert.equal(parsedBinary.mcpServers["archway-commerce"].command, "archway-commerce-mcp");
    assert.deepEqual(parsedBinary.mcpServers["archway-commerce"].args, ["--toolsets", "core"]);

    const badMode = await runAsync(["mcp", "config", "--mode", "invalid"]);
    assert.equal(badMode.status, 1);
    assert.match(badMode.stderr, /--mode must be auto, repo, binary/);
  });
});
