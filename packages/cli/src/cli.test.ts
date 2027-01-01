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
import { DEMO_STOREFRONT_TOKEN, doctor, formatChecks, parseEnv } from "./doctor.ts";
import type { DoctorOptions } from "./doctor.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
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
      for (const usage of [/archway shopify adapt \[app-dir\]/, /archway shopify migrate-theme \[theme-dir\]/, /archway doctor/, /archway app inspect <source>/, /archway mcp config/]) {
        assert.match(out.stdout, usage);
      }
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

  test("after the quickstart (a Compose .env with host ports) the command exits 0 with only --demo", async (t) => {
    const seen: { url?: string; token?: string }[] = [];
    const url = await serve(t, (req, _body, res) => {
      seen.push({ url: req.url, token: req.headers["x-shopify-storefront-access-token"] as string | undefined });
      if (req.url === "/health" || req.url === "/ready" || req.url === "/api/health" || req.url === "/.well-known/ucp") return json(res, 200, { ok: true });
      if (req.url === "/") return json(res, 200, { service: "archway-commerce", apiVersion: "2026-10" });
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
    assert.match(out.stdout, /ok +engine \/ image version +serves \/ready, \/playground, \/\.well-known\/ucp at API 2026-10/);
    assert.deepEqual(seen.map((s) => s.url).sort(), ["/", "/.well-known/ucp", "/api/2026-10/graphql.json", "/api/health", "/health", "/playground", "/ready"]);
  });

  test("the command prints JSON with --json and exits 0 when nothing fails", async (t) => {
    const served = new Set(["/health", "/api/health", "/ready", "/playground", "/.well-known/ucp"]);
    const url = await serve(t, (req, _body, res) => (served.has(req.url ?? "") ? json(res, 200, { ok: true }) : json(res, 404, {})));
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
  test("shopify adapt writes the alias's URL; both flags at once is an error", (t) => {
    const dir = tempDir(t);
    const app = fileURLToPath(new URL("shopify-adapt/catalog-sync/", fixtures));
    const out = run("shopify", "adapt", app, "--api-url", "http://127.0.0.1:4776/", "--org-id", ORG, "--output", join(dir, "a.json"));
    assert.equal(out.status, 0, out.stderr);
    assert.equal((JSON.parse(readFileSync(join(dir, "a.json"), "utf8")) as { apiBaseUrl: string }).apiBaseUrl, "http://127.0.0.1:4776");
    const both = run("shopify", "adapt", app, "--api-url", "http://a.test", "--api-base-url", "http://b.test", "--org-id", ORG, "--output", join(dir, "b.json"));
    assert.equal(both.status, 1);
    assert.match(both.stderr, /Pass --api-base-url or --api-url, not both/);
    assert.match(run("shopify", "adapt", app, "--api-url", "ftp://x", "--org-id", ORG).stderr, /--api-url must be an HTTP or HTTPS URL/);
    assert.match(run("shopify", "adapt", app, "--org-id", ORG).stderr, /--api-base-url must be an absolute HTTP or HTTPS URL/);
  });

  test("shopify migrate-theme puts the alias's URL in the plan", (t) => {
    const dir = tempDir(t);
    const theme = fileURLToPath(new URL("shopify-theme-minimal/", fixtures));
    const out = run("shopify", "migrate-theme", theme, "--target", "astro", "--out", join(dir, "plan"), "--api-url", "http://127.0.0.1:4776", "--org-id", ORG);
    assert.equal(out.status, 0, out.stderr);
    assert.match(readFileSync(join(dir, "plan", "theme-migration-plan.json"), "utf8"), /"apiBaseUrl": "http:\/\/127\.0\.0\.1:4776"/);
  });
});
