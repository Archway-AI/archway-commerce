// @no-db
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createShop, formatCreateShopOutput, parseCreateShopArgs } from "./create-shop.ts";

const SCRIPT = fileURLToPath(new URL("create-shop.ts", import.meta.url));
const PLATFORM_KEY = "cmplat_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

async function listen(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function runCli(t: TestContext, args: readonly string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [SCRIPT, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => { out.stdout += chunk; });
  child.stderr.on("data", (chunk) => { out.stderr += chunk; });
  return once(child, "close").then(([code, signal]) => ({ code, signal, ...out }));
}

describe("create-shop CLI", () => {
  test("--help and -h print usage and exit 0", async (t) => {
    for (const flag of ["--help", "-h"]) {
      const res = await runCli(t, [flag]);
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stderr, "");
      assert.match(res.stdout, /Usage: node scripts\/create-shop\.ts/);
      assert.match(res.stdout, /--api-url/);
      assert.match(res.stdout, /--handle/);
      assert.match(res.stdout, /--currency/);
      assert.match(res.stdout, /--domain/);
      assert.match(res.stdout, /--token/);
      assert.match(res.stdout, /--json/);
    }
  });

  test("validates flags and refuses unsafe URLs or secrets without echoing them", () => {
    assert.deepEqual(
      parseCreateShopArgs(
        ["--name", "Acme Store", "--handle", "acme-store", "--currency", "eur", "--domain", "shop.acme.example"],
        { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY, COMMERCE_API_URL: "https://api.acme.example/" },
      ),
      {
        kind: "create",
        apiUrl: "https://api.acme.example",
        token: PLATFORM_KEY,
        name: "Acme Store",
        handle: "acme-store",
        currency: "EUR",
        domain: "shop.acme.example",
        idempotencyKey: "create-acme-store",
        json: false,
      },
    );

    assert.throws(() => parseCreateShopArgs(["--handle", "acme"], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY }), /--name is required/);
    assert.throws(() => parseCreateShopArgs(["--name", "Acme"], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY }), /--handle is required/);
    assert.throws(() => parseCreateShopArgs(["--name", "Acme", "--handle", "Bad_Handle"], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY }), /--handle/);
    assert.throws(() => parseCreateShopArgs(["--name", "Acme", "--handle", "acme", "--currency", "US"], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY }), /--currency/);
    assert.throws(() => parseCreateShopArgs(["--name", "Acme", "--handle", "acme", "--domain", "https://shop.example"], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY }), /--domain/);
    assert.throws(() => parseCreateShopArgs(["--name", "Acme", "--handle", "acme"], {}), /ARCHWAY_PLATFORM_ADMIN_KEY/);

    assert.throws(
      () => parseCreateShopArgs(["--name", "Acme", "--handle", "acme", "--api-url", "https://user:hunter2@api.example"], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY }),
      (error: Error) => error.message.includes("--api-url") && !error.message.includes("hunter2"),
    );
    assert.throws(
      () => parseCreateShopArgs(["--name", "Acme", "--handle", "acme", "--api-url", "http://api.example.com"], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY }),
      /--api-url must use https for non-loopback hosts/,
    );
    assert.equal(
      parseCreateShopArgs(["--name", "Acme", "--handle", "acme", "--api-url", "http://127.0.0.1:4318"], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY }).kind,
      "create",
    );
    assert.equal(
      parseCreateShopArgs(["--name", "Acme", "--handle", "acme", "--api-url", "http://localhost:4318"], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY }).kind,
      "create",
    );
    assert.throws(
      () => parseCreateShopArgs(["--name", "Acme", "--handle", "acme", "--token", "bad token with space"]),
      (error: Error) => error.message.includes("printable ASCII") && !error.message.includes("bad token"),
    );
  });

  test("POSTs to /admin/v1/platform/shops with bearer token, idempotency key, and JSON output", async (t) => {
    const requests: { method?: string; url?: string; auth?: string; idem?: string; body: Record<string, unknown> }[] = [];
    const apiUrl = await listen(t, async (req, res) => {
      const raw = await readBody(req);
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        idem: typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined,
        body: JSON.parse(raw),
      });
      res.statusCode = 201;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        orgId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
        name: "My Shop",
        handle: "my-shop",
        currency: "CAD",
        country: "CA",
        myshopifyDomain: "shop.example.org",
        staffKey: "cmk_owner_once",
        storefrontToken: "cmpub_once",
        privateStorefrontToken: "cmpvt_once",
      }));
    });

    const jsonRun = await runCli(t, [
      "--api-url", apiUrl,
      "--name", "My Shop",
      "--handle", "my-shop",
      "--currency", "CAD",
      "--country", "CA",
      "--domain", "shop.example.org",
      "--json",
    ], { ARCHWAY_PLATFORM_ADMIN_KEY: PLATFORM_KEY });

    assert.equal(jsonRun.code, 0, jsonRun.stderr);
    assert.equal(jsonRun.stderr, "");
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0], {
      method: "POST",
      url: "/admin/v1/platform/shops",
      auth: `Bearer ${PLATFORM_KEY}`,
      idem: "create-my-shop",
      body: {
        name: "My Shop",
        handle: "my-shop",
        currency: "CAD",
        country: "CA",
        myshopifyDomain: "shop.example.org",
      },
    });
    const parsed = JSON.parse(jsonRun.stdout) as Record<string, unknown>;
    assert.equal(parsed.orgId, "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
    assert.equal(parsed.staffKey, "cmk_owner_once");
    assert.equal(jsonRun.stdout.includes(PLATFORM_KEY), false);

    // Human-readable output via --token flag.
    const humanRun = await runCli(t, [
      "--api-url", apiUrl,
      "--name", "My Shop",
      "--handle", "my-shop",
      "--token", PLATFORM_KEY,
    ]);
    assert.equal(humanRun.code, 0, humanRun.stderr);
    assert.match(humanRun.stdout, /Shop created\./);
    assert.match(humanRun.stdout, /orgId\s+0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b/);
    assert.match(humanRun.stdout, /staffKey\s+cmk_owner_once/);
    assert.match(humanRun.stdout, /storefrontToken\s+cmpub_once/);
    assert.equal(humanRun.stdout.includes(PLATFORM_KEY), false);
  });

  test("refuses redirects and reports HTTP failures cleanly without leaking the platform token", async (t) => {
    let mode: "redirect" | "unauth" | "conflict" | "error" = "redirect";
    const apiUrl = await listen(t, (req, res) => {
      if (mode === "redirect") {
        res.writeHead(302, { location: "http://127.0.0.1:9/elsewhere" }).end();
        return;
      }
      if (mode === "unauth") {
        res.statusCode = 401;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: `unauthorized ${req.headers.authorization}` }));
        return;
      }
      if (mode === "conflict") {
        res.statusCode = 409;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: `Shop handle already exists (${PLATFORM_KEY})` }));
        return;
      }
      res.statusCode = 500;
      res.end(`internal crash ${PLATFORM_KEY}`);
    });

    const baseArgs = ["--api-url", apiUrl, "--name", "My Shop", "--handle", "my-shop", "--token", PLATFORM_KEY];

    mode = "redirect";
    const redir = await runCli(t, baseArgs);
    assert.equal(redir.code, 1);
    assert.match(redir.stderr, /HTTP 302 redirect/);
    assert.equal((redir.stdout + redir.stderr).includes(PLATFORM_KEY), false);

    mode = "unauth";
    const unauth = await runCli(t, baseArgs);
    assert.equal(unauth.code, 1);
    assert.match(unauth.stderr, /Unauthorized \(HTTP 401\)/);
    assert.equal((unauth.stdout + unauth.stderr).includes(PLATFORM_KEY), false);

    mode = "conflict";
    const conflict = await runCli(t, baseArgs);
    assert.equal(conflict.code, 1);
    assert.match(conflict.stderr, /HTTP 409.*Shop handle already exists/);
    assert.equal((conflict.stdout + conflict.stderr).includes(PLATFORM_KEY), false);

    mode = "error";
    const err = await runCli(t, baseArgs);
    assert.equal(err.code, 1);
    assert.match(err.stderr, /Shop creation failed \(HTTP 500\)/);
    assert.equal((err.stdout + err.stderr).includes(PLATFORM_KEY), false);
  });

  test("formats idempotent replay output cleanly when one-time credentials are omitted", async () => {
    const out = formatCreateShopOutput({
      orgId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
      name: "Replay Shop",
      handle: "replay-shop",
    }, false);
    assert.match(out, /Idempotent replay/);
    assert.doesNotMatch(out, /staffKey/);

    await assert.rejects(
      () => createShop(
        {
          kind: "create",
          apiUrl: "http://127.0.0.1:1",
          token: PLATFORM_KEY,
          name: "Down",
          handle: "down",
          idempotencyKey: "create-down",
          json: false,
        },
        async () => new Response("ok", { status: 200 }),
      ),
      /non-JSON response/,
    );
  });
});
