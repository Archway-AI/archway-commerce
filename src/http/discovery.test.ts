import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { after, before, describe, test } from "node:test";
import vm from "node:vm";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import type { Db } from "../db/client.ts";
import { discountCodes, giftCardLedger, giftCards } from "../db/schema.ts";
import { ASSETS, assetUrl, compressedAsset, STRIPE_ENTRY } from "../checkout/asset-names.ts";
import { signPayload, verifyEvent } from "../checkout/stripe.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { hostAllowed, urlPolicyFrom } from "../notifications/url-policy.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { createShopApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";
import {
  discoveryRoutes,
  ENGINE_VERSION,
  isLocalDemoMode,
  isPlaygroundEnabled,
  PLAYGROUND_DEMO_CART_MUTATION,
  PLAYGROUND_INTROSPECTION_QUERY,
  prefersHtml,
  readEngineVersion,
  resolveAdminUrl,
} from "./discovery.ts";

const SERVER_PATH = fileURLToPath(new URL("../server.ts", import.meta.url));
const PKG_VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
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

  test("readEngineVersion reads package.json and falls back safely when unreadable", () => {
    assert.equal(ENGINE_VERSION, PKG_VERSION);
    assert.equal(readEngineVersion(new URL("./does-not-exist.json", import.meta.url)), "unknown");
  });

  test("discoveryRoutes exposes release version in GET / JSON and X-Archway-Version headers on / and /ready", async () => {
    const stubDb = { execute: async () => ({ rows: [{ "?column?": 1 }] }) } as unknown as Db;
    const app = discoveryRoutes(stubDb, { NODE_ENV: "development" });
    const rootJson = await app.request("/", { headers: { accept: "application/json" } });
    assert.equal(rootJson.status, 200);
    assert.equal(rootJson.headers.get("x-archway-version"), ENGINE_VERSION);
    const payload = await rootJson.json() as { version: string; apiVersion: string };
    assert.equal(payload.version, ENGINE_VERSION);
    assert.equal(payload.apiVersion, API_VERSION);
    const rootHtml = await app.request("/", { headers: { accept: "text/html" } });
    assert.equal(rootHtml.status, 200);
    assert.equal(rootHtml.headers.get("x-archway-version"), ENGINE_VERSION);
    const ready = await app.request("/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.headers.get("x-archway-version"), ENGINE_VERSION);
  });

  test("isPlaygroundEnabled enables outside production or when opted in", () => {
    assert.equal(isPlaygroundEnabled({}), true);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "development" }), true);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "test" }), true);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "production" }), false);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "production", ARCHWAY_ENABLE_PLAYGROUND: "0" }), false);
    assert.equal(isPlaygroundEnabled({ NODE_ENV: "production", ARCHWAY_ENABLE_PLAYGROUND: "1" }), true);
  });

  test("isLocalDemoMode and resolveAdminUrl handle local workstations, ARCHWAY_ADMIN_ORIGIN, and deployed environments", () => {
    assert.equal(isLocalDemoMode({}), true);
    assert.equal(isLocalDemoMode({ ARCHWAY_ENV: "local" }), true);
    assert.equal(isLocalDemoMode({ NODE_ENV: "development" }), true);
    assert.equal(isLocalDemoMode({ NODE_ENV: "production", ARCHWAY_ENABLE_PLAYGROUND: "1" }), false);
    assert.equal(isLocalDemoMode({ ARCHWAY_ENV: "staging" }), false);
    assert.equal(isLocalDemoMode({ VERCEL_ENV: "preview" }), false);

    assert.equal(resolveAdminUrl({ ARCHWAY_ENV: "local" }), "http://127.0.0.1:3713");
    assert.equal(resolveAdminUrl({ ARCHWAY_ENV: "local", ADMIN_PORT: "3999" }), "http://127.0.0.1:3999");
    assert.equal(resolveAdminUrl({ ARCHWAY_ADMIN_ORIGIN: "https://admin.shop.example/sign-in" }), "https://admin.shop.example");
    assert.equal(resolveAdminUrl({ NODE_ENV: "production" }), null);
    assert.equal(resolveAdminUrl({ NODE_ENV: "production", ARCHWAY_ADMIN_ORIGIN: "https://admin.shop.example" }), "https://admin.shop.example");
  });
});

describe("engine discovery, readiness, playground, and MCP/UCP CORS", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shopName: string;

  before(async () => {
    t = await testDatabase("discovery");
    const seeded = await seedShop(t.db);
    shopName = "Secret Tenant Boutique 999";
    await t.pool.query("update base.cm__shops set name = $1, storefront_token_sha256 = $2 where org_id = $3", [
      shopName,
      createHash("sha256").update("prototype-not-a-secret").digest("hex"),
      seeded.orgId,
    ]);
    await t.db.insert(discountCodes).values({
      orgId: seeded.orgId,
      id: randomUUIDv7(),
      code: "WELCOME10",
      kind: "percentage",
      percentOff: "10.00",
      active: true,
    });
    const cardId = randomUUIDv7();
    await t.db.insert(giftCards).values({
      orgId: seeded.orgId,
      id: cardId,
      legacyId: 4200000000001n,
      codeSha256: createHash("sha256").update("DEMOGIFTCARD2026", "utf8").digest("hex"),
      lastCharacters: "2026",
      currency: "CAD",
      initialMinor: 10000n,
      balanceMinor: 10000n,
      issuedBy: "seed",
    });
    await t.db.insert(giftCardLedger).values({
      orgId: seeded.orgId,
      id: randomUUIDv7(),
      giftCardId: cardId,
      kind: "issue",
      amountMinor: 10000n,
      balanceAfterMinor: 10000n,
      refType: "seed",
      refId: "demo",
    });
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
      assert.equal(res.headers.get("x-archway-version"), ENGINE_VERSION);
      assert.match(res.headers.get("vary") ?? "", /\bAccept\b/i);
      const raw = await res.text();
      assert.ok(!raw.includes(shopName), "must not leak tenant data");
      assert.deepEqual(JSON.parse(raw), {
        service: "archway-commerce",
        version: ENGINE_VERSION,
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
    assert.equal(res.headers.get("x-archway-version"), ENGINE_VERSION);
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
    assert.ok(body.includes('href="http://127.0.0.1:3713"'), "landing page must include Merchant Admin link in local mode");
    assert.ok(body.includes("Open Merchant Admin"));
    assert.ok(!body.includes('<a href="/.well-known/ucp">'), "UCP profile must not be a clickable 404 link on shopless localhost");
    assert.ok(body.includes("<code>/.well-known/ucp</code>"));
    assert.match(body, /verified shop host required/i);
    assert.ok(!body.includes(shopName));
    assert.doesNotMatch(body, /<(?:script|link|img)\b[^>]+https?:\/\//i, "landing page must not reference external CDNs");
    const externalUrls = body.match(/https?:\/\/[^\s"'<>]+/gi) ?? [];
    assert.deepEqual(new Set(externalUrls), new Set(["http://127.0.0.1:3713"]), "only the Merchant Admin link may use an absolute URL");

    const prodApp = await createShopApp(t.db, { env: PROD_BASE_ENV });
    const prodBody = await (await prodApp.request("/", { headers: { accept: "text/html" } })).text();
    assert.ok(!prodBody.includes("127.0.0.1:3713"), "production landing page must not link to localhost Merchant Admin");

    const configuredApp = await createShopApp(t.db, { env: { ...PROD_BASE_ENV, ARCHWAY_ADMIN_ORIGIN: "https://admin.merchant.example" } });
    const configuredBody = await (await configuredApp.request("/", { headers: { accept: "text/html" } })).text();
    assert.ok(configuredBody.includes('href="https://admin.merchant.example"'));
  });

  test("GET /ready coalesces concurrent probes, caches ok briefly, never caches failure, and throttles per IP", async () => {
    let calls = 0;
    let healthy = true;
    let releaseProbe: (() => void) | undefined;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const gatedDb = {
      execute: async () => {
        calls++;
        if (calls === 1) await probeGate;
        if (!healthy) throw new Error("db unreachable");
        return { rows: [{ "?column?": 1 }] };
      },
    } as unknown as Db;

    const app = discoveryRoutes(gatedDb, { NODE_ENV: "development" }, (spec) => makeLimiter({ ...spec, max: 6 }));
    const req = (ip = "198.51.100.10") => app.request("/ready", undefined, { incoming: { socket: { remoteAddress: ip } } });

    const burst = Promise.all([req("198.51.100.1"), req("198.51.100.2"), req("198.51.100.3"), req("198.51.100.4")]);
    releaseProbe!();
    const responses = await burst;
    for (const res of responses) {
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
    }
    assert.equal(calls, 1, "concurrent /ready probes must coalesce into 1 DB execution");

    assert.equal((await req("198.51.100.5")).status, 200);
    assert.equal(calls, 1);

    const limitedIp = "198.51.100.77";
    for (let i = 0; i < 6; i++) assert.equal((await req(limitedIp)).status, 200);
    const blocked = await req(limitedIp);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);

    let failCalls = 0;
    let isUp = false;
    const flakyDb = {
      execute: async () => {
        failCalls++;
        if (!isUp) throw new Error("down");
        return { rows: [{ "?column?": 1 }] };
      },
    } as unknown as Db;
    const flakyApp = discoveryRoutes(flakyDb, { NODE_ENV: "development" });
    assert.equal((await flakyApp.request("/ready")).status, 503);
    assert.equal((await flakyApp.request("/ready")).status, 503);
    assert.equal(failCalls, 2, "failed probes must not be cached");
    isUp = true;
    assert.equal((await flakyApp.request("/ready")).status, 200);
    assert.equal(failCalls, 3);
  });

  test("GET /ready returns 200 {ok:true} when DB is reachable and 503 {ok:false} without error details when DB fails", async () => {
    const app = await createShopApp(t.db, { env: { NODE_ENV: "development" } });
    const okRes = await app.request("/ready");
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(okRes.headers.get("x-archway-version"), ENGINE_VERSION);
    assert.deepEqual(await okRes.json(), { ok: true });

    const brokenDb = {
      execute: async () => { throw new Error("FATAL: password authentication failed for user postgres at 10.0.0.1:5432"); },
    } as unknown as Db;
    const brokenApp = discoveryRoutes(brokenDb, { NODE_ENV: "development" });
    const failRes = await brokenApp.request("/ready");
    assert.equal(failRes.status, 503);
    assert.equal(failRes.headers.get("cache-control"), "no-store");
    assert.equal(failRes.headers.get("x-archway-version"), ENGINE_VERSION);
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
    assert.equal(res.headers.get("x-archway-version"), ENGINE_VERSION);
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
    assert.ok(html.includes('href="http://127.0.0.1:3713"'));
    assert.ok(html.includes("Merchant Admin"));
    assert.ok(html.includes("Shop + Products"));
    assert.ok(html.includes("Demo Cart + Checkout"));
    assert.ok(html.includes("Admin Orders"));
    assert.ok(html.includes("X-Shopify-Storefront-Access-Token"));
    assert.ok(html.includes("X-Shopify-Access-Token"));
    assert.ok(html.includes("Fill demo token"));
    assert.ok(html.includes("Demo storefront token prefilled for the local seeded shop"));
    assert.ok(!html.includes("Click Fill demo token for the local seeded shop (prototype-not-a-secret)"));
    assert.ok(html.includes("Paste your cmk_... owner key from quickstart"));
    assert.ok(html.includes("new Headers()"));
    assert.ok(html.includes("variants(first: 2)"));
    assert.ok(html.includes("Open hosted checkout"));
    assert.ok(html.includes("Copy as curl"));
    assert.ok(html.includes("$ARCHWAY_STOREFRONT_TOKEN"));
    assert.ok(html.includes("$ARCHWAY_OWNER_KEY"));
    assert.ok(html.includes("Schema Explorer"));
    assert.ok(html.includes("__schema"));
    assert.ok(html.includes("currencyCode"));
    assert.ok(html.includes("products(first: 5)"));
    assert.ok(html.includes(JSON.stringify(PLAYGROUND_INTROSPECTION_QUERY)));
    assert.ok(html.includes(JSON.stringify(PLAYGROUND_DEMO_CART_MUTATION)));
    assert.doesNotMatch(html, /<(?:script|link|img)\b[^>]+https?:\/\//i, "playground must not load external CDNs");
    assert.doesNotMatch(html, /\sstyle="/i, "playground must not use inline style attributes blocked by nonce CSP");

    // Execute the actual inline playground script in a DOM stub wired to the live app to verify first-click Run,
    // Demo Cart + Checkout -> real HTTP 200 zero-due review screen, and Copy as curl token handling.
    const runPlaygroundScript = (pageHtml: string, targetApp: Awaited<ReturnType<typeof createShopApp>>) => {
      const scriptMatch = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(pageHtml);
      assert.ok(scriptMatch?.[1], "expected inline playground script");
      let copied = "";
      type Listener = (ev?: { preventDefault?: () => void; metaKey?: boolean; ctrlKey?: boolean; key?: string }) => unknown;
      type StubEl = {
        id: string;
        value: string;
        textContent: string;
        type: string;
        disabled: boolean;
        href: string;
        target: string;
        rel: string;
        open: boolean;
        className: string;
        children: StubEl[];
        classList: {
          add: (c: string) => void;
          remove: (c: string) => void;
          toggle: (c: string, force?: boolean) => boolean;
          contains: (c: string) => boolean;
        };
        setAttribute: (k: string, v: string) => void;
        getAttribute: (k: string) => string | null;
        addEventListener: (ev: string, fn: Listener) => void;
        click: () => Promise<void>;
        focus: () => void;
        select: () => void;
        remove: () => void;
        replaceChildren: () => void;
        appendChild: (child: StubEl) => StubEl;
      };
      const makeEl = (id: string, dataset: Record<string, string> = {}): StubEl => {
        const classes = new Set<string>(id === "schema-drawer" ? ["hidden"] : []);
        const attrs = new Map<string, string>(Object.entries(dataset));
        const listeners = new Map<string, Listener[]>();
        const children: StubEl[] = [];
        const el: StubEl = {
          id,
          value: id === "variables" || id === "headers" ? "{}" : "",
          textContent: "",
          type: id === "token" ? "password" : "text",
          disabled: false,
          href: "",
          target: "",
          rel: "",
          open: false,
          className: "",
          children,
          classList: {
            add: (c: string) => { classes.add(c); },
            remove: (c: string) => { classes.delete(c); },
            toggle: (c: string, force?: boolean) => {
              const next = force === undefined ? !classes.has(c) : force;
              if (next) classes.add(c); else classes.delete(c);
              return next;
            },
            contains: (c: string) => classes.has(c),
          },
          setAttribute: (k: string, v: string) => { attrs.set(k, v); },
          getAttribute: (k: string) => attrs.get(k) ?? null,
          addEventListener: (ev: string, fn: Listener) => { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); },
          click: async () => {
            for (const fn of listeners.get("click") ?? []) await fn();
          },
          focus: () => {},
          select: () => {},
          remove: () => {},
          replaceChildren: () => { children.length = 0; },
          appendChild: (child: ReturnType<typeof makeEl>) => { children.push(child); return child; },
        };
        return el;
      };
      const ids = [
        "mode-storefront", "mode-admin", "run", "copy-curl", "toggle-token", "fill-demo-token",
        "toggle-schema", "schema-refresh", "schema-close", "token", "token-label", "token-hint",
        "endpoint-label", "query", "variables", "headers", "status", "timing", "meta", "cost",
        "checkout-banner", "output", "schema-drawer", "schema-filter", "schema-status", "schema-list",
      ];
      const byId = new Map(ids.map((id) => [id, makeEl(id)]));
      const presetBtns = ["shopProducts", "cartCreate", "adminOrders"].map((name) => makeEl(`preset-${name}`, { "data-preset": name }));
      const flush = async () => {
        for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
      };
      const sandbox = {
        window: { location: { origin: "http://127.0.0.1:4318" } },
        navigator: { clipboard: { writeText: async (text: string) => { copied = text; } } },
        document: {
          getElementById: (id: string) => byId.get(id) ?? null,
          querySelectorAll: (sel: string) => (sel === "[data-preset]" ? presetBtns : []),
          createElement: (tag: string) => makeEl(tag),
          addEventListener: () => {},
          execCommand: () => true,
          body: { appendChild: () => {} },
        },
        Headers,
        URL,
        performance,
        setTimeout: () => 0,
        clearTimeout: () => {},
        fetch: (path: string, init?: RequestInit) => targetApp.request(path, init),
      };
      vm.runInNewContext(scriptMatch[1], sandbox);
      return {
        byId,
        presetBtns,
        getCopied: () => copied,
        flush,
      };
    };

    const pg = runPlaygroundScript(html, app);
    assert.equal(pg.byId.get("token")!.value, "prototype-not-a-secret", "local demo mode must prefill demo storefront token on boot");
    assert.equal(pg.byId.get("token-hint")!.textContent, "Demo storefront token prefilled for the local seeded shop. Kept in memory only.");

    // Click #1 on Run immediately returns HTTP 200 without typing a token.
    await pg.byId.get("run")!.click();
    await pg.flush();
    assert.equal(pg.byId.get("status")!.textContent, "HTTP 200");
    const firstOut = JSON.parse(pg.byId.get("output")!.textContent) as { data?: { shop?: { name: string }; products?: { nodes: unknown[] } }; errors?: unknown[] };
    assert.equal(firstOut.errors, undefined);
    assert.equal(firstOut.data?.shop?.name, shopName);

    // Copy as curl in local demo storefront mode emits the actual public demo storefront token.
    await pg.byId.get("copy-curl")!.click();
    await pg.flush();
    assert.ok(pg.getCopied().includes("'X-Shopify-Storefront-Access-Token: prototype-not-a-secret'"), pg.getCopied());

    // Switching to a non-demo storefront token redacts it as $ARCHWAY_STOREFRONT_TOKEN.
    pg.byId.get("token")!.value = "custom_private_sf_token_999";
    await pg.byId.get("copy-curl")!.click();
    await pg.flush();
    assert.ok(pg.getCopied().includes("$ARCHWAY_STOREFRONT_TOKEN"), pg.getCopied());
    assert.ok(!pg.getCopied().includes("custom_private_sf_token_999"), "must redact non-demo storefront token");
    pg.byId.get("token")!.value = "prototype-not-a-secret";

    // Switching to Admin mode with a cmk_* owner key redacts it as $ARCHWAY_OWNER_KEY.
    await pg.byId.get("mode-admin")!.click();
    pg.byId.get("token")!.value = "cmk_super_secret_owner_key_999";
    await pg.byId.get("copy-curl")!.click();
    await pg.flush();
    assert.ok(pg.getCopied().includes("$ARCHWAY_OWNER_KEY"), pg.getCopied());
    assert.ok(!pg.getCopied().includes("cmk_super_secret_owner_key_999"), "must never emit cmk_* owner key in copied curl");

    // Selecting Demo Cart + Checkout auto-populates a real variant GID, creates a $0 cart, and opens a real HTTP 200 checkout review screen.
    await pg.presetBtns[1]!.click();
    await pg.flush();
    const demoVars = JSON.parse(pg.byId.get("variables")!.value) as {
      input: { lines: { merchandiseId: string; quantity: number }[]; discountCodes: string[]; giftCardCodes: string[] };
    };
    assert.match(demoVars.input.lines[0]!.merchandiseId, /^gid:\/\/shopify\/ProductVariant\/\d+$/);
    assert.deepEqual(demoVars.input.discountCodes, ["WELCOME10"]);
    assert.deepEqual(demoVars.input.giftCardCodes, ["DEMO-GIFT-CARD-2026"]);

    await pg.byId.get("run")!.click();
    await pg.flush();
    assert.equal(pg.byId.get("status")!.textContent, "HTTP 200");
    const cartOut = JSON.parse(pg.byId.get("output")!.textContent) as {
      data?: { cartCreate?: { cart?: { checkoutUrl: string; totalQuantity: number; cost: { totalAmount: { amount: string } } }; userErrors: unknown[] } };
      errors?: unknown[];
    };
    assert.equal(cartOut.errors, undefined);
    assert.deepEqual(cartOut.data?.cartCreate?.userErrors, []);
    assert.equal(cartOut.data?.cartCreate?.cart?.totalQuantity, 1);
    assert.equal(Number(cartOut.data?.cartCreate?.cart?.cost.totalAmount.amount), 0);
    const checkoutUrl = cartOut.data?.cartCreate?.cart?.checkoutUrl;
    assert.ok(checkoutUrl, "Demo Cart + Checkout must return checkoutUrl");
    const bannerLink = pg.byId.get("checkout-banner")!.children.find((child) => child.href);
    assert.equal(bannerLink?.href, checkoutUrl);
    const checkoutParsed = new URL(checkoutUrl);
    const checkoutRes = await app.request(`${checkoutParsed.pathname}${checkoutParsed.search}`, { headers: { accept: "text/html" } });
    assert.equal(checkoutRes.status, 200, "Open hosted checkout must render HTTP 200 review screen");
    const checkoutHtml = await checkoutRes.text();
    assert.ok(checkoutHtml.includes('name="confirm_token"'), "review screen must render confirm_token form");

    // In production with ARCHWAY_ENABLE_PLAYGROUND=1, demo token is NOT prefilled and Copy as curl never emits it.
    const prodOnApp = await createShopApp(t.db, { env: { ...PROD_BASE_ENV, ARCHWAY_ENABLE_PLAYGROUND: "1" } });
    const prodHtml = await (await prodOnApp.request("/playground")).text();
    const prodPg = runPlaygroundScript(prodHtml, prodOnApp);
    assert.equal(prodPg.byId.get("token")!.value, "", "production playground must not prefill demo token");
    assert.equal(prodPg.byId.get("fill-demo-token")!.classList.contains("hidden"), true);
    prodPg.byId.get("token")!.value = "prototype-not-a-secret";
    await prodPg.byId.get("copy-curl")!.click();
    await prodPg.flush();
    assert.ok(prodPg.getCopied().includes("$ARCHWAY_STOREFRONT_TOKEN"));
    assert.ok(!prodPg.getCopied().includes("prototype-not-a-secret"), "production curl must never emit demo token");

    const { rows: [shopRow] } = await t.pool.query<{ org_id: string }>("select org_id from base.cm__shops limit 1");
    const owner = await createKey(t.db, { orgId: shopRow.org_id, kind: "person", role: "owner", display: "Playground Owner" });
    const adminPresetRes = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Access-Token": owner.key },
      body: JSON.stringify({
        query: "query AdminOverview { shop { name currencyCode } products(first: 5) { nodes { id title handle status } } orders(first: 5) { nodes { id name } } }",
      }),
    });
    assert.equal(adminPresetRes.status, 200);
    const adminPresetJson = await adminPresetRes.json() as { data?: { shop?: { name: string; currencyCode: string }; products?: { nodes: unknown[] }; orders?: { nodes: unknown[] } }; errors?: unknown[]; extensions?: { cost?: { requestedQueryCost: number } } };
    assert.equal(adminPresetJson.errors, undefined);
    assert.equal(adminPresetJson.data?.shop?.name, shopName);
    assert.ok((adminPresetJson.data?.products?.nodes.length ?? 0) >= 1);
    assert.ok(typeof adminPresetJson.extensions?.cost?.requestedQueryCost === "number");

    type IntrospectionTypeRef = { kind: string; name?: string | null; ofType?: IntrospectionTypeRef | null };
    type IntrospectionType = {
      name: string;
      fields?: { name: string; type: IntrospectionTypeRef; args?: { name: string; type: IntrospectionTypeRef }[] }[] | null;
      inputFields?: { name: string; type: IntrospectionTypeRef }[] | null;
    };
    const formatTypeRef = (ref: IntrospectionTypeRef | null | undefined): string => {
      if (!ref) return "Unknown";
      if (ref.kind === "NON_NULL") return `${formatTypeRef(ref.ofType)}!`;
      if (ref.kind === "LIST") return `[${formatTypeRef(ref.ofType)}]`;
      return ref.name || "Unknown";
    };
    const collectFormattedTypes = (types: IntrospectionType[]) => {
      const formatted = new Set<string>();
      const unknowns: string[] = [];
      for (const type of types) {
        if (!type.name || type.name.startsWith("__")) continue;
        for (const field of type.fields ?? []) {
          const rendered = formatTypeRef(field.type);
          formatted.add(rendered);
          if (rendered.includes("Unknown")) unknowns.push(`${type.name}.${field.name}: ${rendered}`);
          for (const arg of field.args ?? []) {
            const argType = formatTypeRef(arg.type);
            formatted.add(argType);
            if (argType.includes("Unknown")) unknowns.push(`${type.name}.${field.name}(${arg.name}): ${argType}`);
          }
        }
        for (const input of type.inputFields ?? []) {
          const inputType = formatTypeRef(input.type);
          formatted.add(inputType);
          if (inputType.includes("Unknown")) unknowns.push(`${type.name}.${input.name}: ${inputType}`);
        }
      }
      return { formatted, unknowns };
    };

    const sfIntrospect = await app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": "prototype-not-a-secret" },
      body: JSON.stringify({ query: PLAYGROUND_INTROSPECTION_QUERY }),
    });
    assert.equal(sfIntrospect.status, 200);
    const sfIntrospectJson = await sfIntrospect.json() as { data?: { __schema?: { queryType?: { name: string }; types?: IntrospectionType[] } }; errors?: unknown[] };
    assert.equal(sfIntrospectJson.errors, undefined);
    assert.equal(sfIntrospectJson.data?.__schema?.queryType?.name, "QueryRoot");
    assert.ok((sfIntrospectJson.data?.__schema?.types?.length ?? 0) > 20);
    const sfTypes = collectFormattedTypes(sfIntrospectJson.data?.__schema?.types ?? []);
    assert.deepEqual(sfTypes.unknowns, [], "Storefront introspection must resolve deeply nested non-null list types without Unknown");
    assert.equal(sfTypes.formatted.has("[Product!]!"), true, "expected [Product!]! in Storefront schema");
    assert.equal(sfTypes.formatted.has("[UserError!]!"), true, "expected [UserError!]! in Storefront schema");

    const adminIntrospect = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Access-Token": owner.key },
      body: JSON.stringify({ query: PLAYGROUND_INTROSPECTION_QUERY }),
    });
    assert.equal(adminIntrospect.status, 200);
    const adminIntrospectJson = await adminIntrospect.json() as { data?: { __schema?: { queryType?: { name: string }; types?: IntrospectionType[] } }; errors?: unknown[] };
    assert.equal(adminIntrospectJson.errors, undefined);
    assert.ok((adminIntrospectJson.data?.__schema?.types?.length ?? 0) > 20);
    const adminTypes = collectFormattedTypes(adminIntrospectJson.data?.__schema?.types ?? []);
    assert.deepEqual(adminTypes.unknowns, [], "Admin introspection must resolve deeply nested non-null list types without Unknown");
    assert.equal(adminTypes.formatted.has("[Product!]!"), true, "expected [Product!]! in Admin schema");
    assert.equal(adminTypes.formatted.has("[UserError!]!"), true, "expected [UserError!]! in Admin schema");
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
    assert.match(run.stderr, /\.\/scripts\/quickstart\.sh/);
    assert.match(run.stderr, /127\.0\.0\.1:54417:5432/);
    assert.match(run.stderr, /POSTGRES_PASSWORD=dev/);
    assert.match(run.stderr, /postgres:18/);
    assert.doesNotMatch(run.stderr, /docker compose up -d db/);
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
