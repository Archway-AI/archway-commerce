import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { after, before, describe, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/client.ts";
import { ASSETS, assetUrl, compressedAsset, STRIPE_ENTRY } from "../checkout/asset-names.ts";
import { signPayload, verifyEvent } from "../checkout/stripe.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { hostAllowed, urlPolicyFrom } from "../notifications/url-policy.ts";
import { createShopApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";
import { discoveryRoutes, isPlaygroundEnabled, prefersHtml } from "./discovery.ts";

const SERVER_PATH = fileURLToPath(new URL("../server.ts", import.meta.url));
const PROD_BASE_ENV = {
  NODE_ENV: "production",
  ARCHWAY_REQUIRE_TENANT_RLS: "0",
  ARCHWAY_SECRETS_KEY: "a".repeat(64),
  CRON_SECRET: "c".repeat(40),
};

describe("Accept negotiation & playground gating", () => {
  test("prefersHtml negotiates RFC 9110 Accept headers accurately", () => {
    assert.equal(prefersHtml(undefined), false);
    assert.equal(prefersHtml(""), false);
    assert.equal(prefersHtml("*/*"), false);
    assert.equal(prefersHtml("application/json"), false);
    assert.equal(prefersHtml("text/*"), false);
    assert.equal(prefersHtml("text/html;q=0"), false);
    assert.equal(prefersHtml("text/html;q=0.5, application/json;q=0.9"), false);
    assert.equal(prefersHtml("application/json, text/html"), false);
    assert.equal(prefersHtml("text/html"), true);
    assert.equal(prefersHtml("text/html, application/json"), true);
    assert.equal(prefersHtml("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"), true);
  });

  test("isPlaygroundEnabled enables outside production or when opted in", () => {
    assert.equal(isPlaygroundEnabled({}), true);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "development" }), true);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "test" }), true);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "production" }), false);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "production", ARCHWAY_ENABLE_PLAYGROUND: "0" }), false);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "production", ARCHWAY_ENABLE_PLAYGROUND: "1" }), true);
  });
});

describe("engine discovery, readiness, playground, and MCP/UCP CORS", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shopName: string;

  before(async () => {
    t = await testDatabase("discovery");
    const seeded = await seedShop(t.db);
    shopName = "Secret Tenant Boutique 999";
    await t.pool.query("update base.cm__shops set name = $1 where org_id = $2", [shopName, seeded.orgId]);
    assert.ok(seeded.orgId);
  });
  after(() => t.drop());

  test("GET / returns JSON discovery by default without leaking tenant data", async () => {
    const app = await createShopApp(t.db, { env: { NODE_ENV: "development" } });
    for (const accept of [undefined, "*/*", "application/json", "text/html;q=0.4, application/json;q=0.9"]) {
      const headers = accept ? { accept } : undefined;
      const res = await app.request("/", { headers });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.match(res.headers.get("vary") ?? "", /\bAccept\b/i);
      const raw = await res.text();
      assert.ok(!raw.includes(shopName), "must not leak tenant data");
      assert.deepEqual(JSON.parse(raw), {
        service: "archway-commerce",
        apiVersion: API_VERSION,
        endpoints: {
          health: "/health",
          ready: "/ready",
          storefrontGraphql: `/api/${API_VERSION}/graphql.json`,
          adminGraphql: `/admin/api/${API_VERSION}/graphql.json`,
          adminApi: "/admin/v1",
          ucpProfile: "/.well-known/ucp",
          customerMcp: "/customer/api/mcp",
          playground: "/playground",
        },
      });
    }
  });

  test("GET / returns a zero-CDN HTML landing page with strict nonce CSP when Accept prefers text/html", async () => {
    const app = await createShopApp(t.db, { env: { NODE_ENV: "development" } });
    const res = await app.request("/", {
      headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /style-src 'nonce-[A-Za-z0-9+/=]+'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:\/\//);
    const body = await res.text();
    assert.ok(body.includes(`/api/${API_VERSION}/graphql.json`));
    assert.ok(body.includes("/playground"));
    assert.ok(!body.includes(shopName));
    assert.doesNotMatch(body, /https?:\/\//i, "landing page must not reference external CDNs");
  });

  test("GET /ready returns 200 {ok:true} when DB is reachable and 503 {ok:false} without error details when DB fails", async () => {
    const app = await createShopApp(t.db, { env: { NODE_ENV: "development" } });
    const okRes = await app.request("/ready");
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(await okRes.json(), { ok: true });

    const brokenDb = {
      execute: async () => { throw new Error("FATAL: password authentication failed for user postgres at 10.0.0.1:5432"); },
    } as unknown as Db;
    const brokenApp = discoveryRoutes(brokenDb, { NODE_ENV: "development" });
    const failRes = await brokenApp.request("/ready");
    assert.equal(failRes.status, 503);
    assert.equal(failRes.headers.get("cache-control"), "no-store");
    const raw = await failRes.text();
    assert.deepEqual(JSON.parse(raw), { ok: false });
    assert.doesNotMatch(raw, /postgres|password|10\.0\.0\.1|FATAL/i);
  });

  test("GET /playground serves self-contained zero-CDN GraphQL explorer in dev", async () => {
    const app = await createShopApp(t.db, { env: { NODE_ENV: "development" } });
    const res = await app.request("/playground");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    const csp = res.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];
    assert.ok(nonce, `expected script-src nonce in CSP: ${csp}`);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:\/\//);
    const html = await res.text();
    assert.ok(html.includes(`<style nonce="${nonce}">`));
    assert.ok(html.includes(`<script nonce="${nonce}">`));
    assert.ok(html.includes(`/api/${API_VERSION}/graphql.json`));
    assert.ok(html.includes(`/admin/api/${API_VERSION}/graphql.json`));
    assert.ok(html.includes("Shop + Products"));
    assert.ok(html.includes("Cart Create"));
    assert.ok(html.includes("Admin Orders"));
    assert.ok(html.includes("X-Shopify-Storefront-Access-Token"));
    assert.ok(html.includes("X-Shopify-Access-Token"));
    assert.doesNotMatch(html, /https?:\/\//i, "playground must not load external CDNs");
    assert.doesNotMatch(html, /\sstyle="/i, "playground must not use inline style attributes blocked by nonce CSP");
  });

  test("GET /playground returns 404 in production unless ARCHWAY_ENABLE_PLAYGROUND=1", async () => {
    const prodOff = await createShopApp(t.db, { env: PROD_BASE_ENV });
    const offRes = await prodOff.request("/playground");
    assert.equal(offRes.status, 404);
    assert.equal(offRes.headers.get("cache-control"), "no-store");

    const discoveryOff = await (await prodOff.request("/")).json() as { endpoints: { playground: string | null } };
    assert.equal(discoveryOff.endpoints.playground, null);
    const htmlOff = await (await prodOff.request("/", { headers: { accept: "text/html" } })).text();
    assert.ok(!htmlOff.includes("/playground"));

    const prodOn = await createShopApp(t.db, { env: { ...PROD_BASE_ENV, ARCHWAY_ENABLE_PLAYGROUND: "1" } });
    const onRes = await prodOn.request("/playground");
    assert.equal(onRes.status, 200);
    assert.match(onRes.headers.get("content-type") ?? "", /text\/html/);
    const discoveryOn = await (await prodOn.request("/")).json() as { endpoints: { playground: string | null } };
    assert.equal(discoveryOn.endpoints.playground, "/playground");
  });

  test("Customer MCP, OAuth protected resource, and UCP profile endpoints return CORS headers", async () => {
    const app = await createShopApp(t.db, { env: { NODE_ENV: "development" } });
    const origin = "https://inspector.modelcontextprotocol.io";
    const paths = [
      "/customer/api/mcp",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/customer/api/mcp",
      "/.well-known/ucp",
    ];
    for (const path of paths) {
      const preflight = await app.request(path, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": path === "/customer/api/mcp" ? "POST" : "GET" },
      });
      assert.equal(preflight.headers.get("access-control-allow-origin"), "*", `OPTIONS ${path}`);
    }
    const mcp401 = await app.request("/customer/api/mcp", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(mcp401.status, 401);
    assert.equal(mcp401.headers.get("access-control-allow-origin"), "*");
    assert.match(mcp401.headers.get("access-control-expose-headers") ?? "", /WWW-Authenticate/i);
  });
});

describe("startup diagnostics, checkout asset compression, webhook crypto, and url-policy", () => {
  test("missing DATABASE_URL prints an actionable stderr hint and exits 1 without a stack trace", () => {
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.DATABASE_URL;
    const run = spawnSync(process.execPath, [SERVER_PATH], {
      cwd: tmpdir(),
      env: cleanEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Missing DATABASE_URL/);
    assert.doesNotMatch(run.stderr, /\n\s+at\s+/, "must not dump a raw stack trace");
  });

  test("pixels.js, thanks.js, and pending.js are content-hashed and pre-compressed lazily", () => {
    for (const name of ["pixels.js", "thanks.js", "pending.js"] as const) {
      const url = assetUrl(name);
      const file = url.slice("/checkout-assets/".length);
      assert.match(file, new RegExp(`^${name.replace(".js", "")}\\.[0-9a-f]{12}\\.js$`));

      const br = compressedAsset(file, "gzip, deflate, br");
      assert.ok(br);
      assert.equal(br.encoding, "br");
      assert.equal(br.cacheControl, "public, max-age=31536000, immutable");
      assert.equal(br.contentType, ASSETS[name].type);
      assert.equal(brotliDecompressSync(br.body).toString("utf8"), ASSETS[name].body);

      // Second call reuses the cached pre-compressed buffer without re-compressing.
      const brCached = compressedAsset(file, "br");
      assert.equal(brCached?.body, br.body);

      const gz = compressedAsset(file, "gzip, br;q=0");
      assert.ok(gz);
      assert.equal(gz.encoding, "gzip");
      assert.equal(gunzipSync(gz.body).toString("utf8"), ASSETS[name].body);

      const plain = compressedAsset(name, undefined);
      assert.ok(plain);
      assert.equal(plain.encoding, undefined);
      assert.equal(plain.cacheControl, "public, max-age=300");
      assert.equal(Buffer.from(plain.body).toString("utf8"), ASSETS[name].body);

      const stale = compressedAsset(name.replace(".js", ".000000000000.js"), "gzip");
      assert.ok(stale);
      assert.equal(stale.cacheControl, "public, max-age=300");
    }

    const stripe = compressedAsset(STRIPE_ENTRY.file, "br");
    assert.ok(stripe);
    assert.equal(stripe.encoding, "br");
    assert.equal(stripe.cacheControl, "public, max-age=31536000, immutable");
    assert.equal(brotliDecompressSync(stripe.body).toString("utf8"), STRIPE_ENTRY.body);

    assert.equal(compressedAsset("analytics.000000000000.js", "br"), null);
    assert.equal(compressedAsset("nonexistent.js", "br"), null);
  });

  test("signPayload and verifyEvent verify valid signatures, rotation headers, and reject tampering", () => {
    const secret = "whsec_test_discovery_suite_secret";
    const body = JSON.stringify({ id: "evt_1", object: "event", type: "checkout.session.completed", created: 1700000000, livemode: false, data: { object: {} } });
    const sig = signPayload(body, secret);
    const event = verifyEvent(body, sig, secret);
    assert.equal(event.id, "evt_1");
    assert.equal(verifyEvent(Buffer.from(body, "utf8"), sig, secret).id, "evt_1");
    // Multiple v1 signatures (key rotation)
    const rotated = `${sig.split(",")[0]},v1=${"0".repeat(64)},${sig.split(",")[1]}`;
    assert.equal(verifyEvent(body, rotated, secret).id, "evt_1");
    assert.throws(() => verifyEvent(`${body} `, sig, secret), /signature/i);
    assert.throws(() => verifyEvent(body, sig, "whsec_wrong"), /signature/i);
    assert.throws(() => verifyEvent("{bad json", signPayload("{bad json", secret), secret), SyntaxError);
  });

  test("url-policy allows shop origins and rejects external hosts without loading parse5", () => {
    const policy = urlPolicyFrom(["shop.example"], null, { publicUrl: "https://api.example" });
    assert.equal(hostAllowed("https://shop.example/logo.png", policy), true);
    assert.equal(hostAllowed("https://api.example/media/1.png", policy), true);
    assert.equal(hostAllowed("https://evil.example/logo.png", policy), false);
    assert.equal(hostAllowed("/relative/logo.png", policy), true);
  });
});
