// Review items G15 (CORS only on the Storefront API), G18 (log redaction), G20 (cron bearer check), G22 (variant writes lock the
// product first), G25 (Stripe dashboard link follows the key mode), G28 (storefront webhooks stop retrying), G31 (orders cursor
// bounds). One database for the ones that need it.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { lockProduct } from "../admin/catalog.ts";
import { updateVariant, setStock } from "../admin/variants.ts";
import { adminRoutes } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { outbox, products, variants } from "../db/schema.ts";
import { dashboardBase, stripeUrl } from "../orders/pages.ts";
import { settingsFromEnv, useSettingsSource } from "../shop/settings.ts";
import { createApp } from "../server.ts";
import { deliverOutbox } from "../webhooks/outbox.ts";
import { cleanText } from "./log.ts";
import { cronRoutes } from "./cron.ts";
import { Hono } from "hono";

let t: Awaited<ReturnType<typeof testDatabase>>;
let shop: Shop;
before(async () => { t = await testDatabase("f3h"); shop = await seedShop(t.db); });
after(async () => { await t.drop(); });

describe("G15 CORS belongs to the Storefront API only", () => {
  const ORIGIN = "https://evil.example";
  test("checkout, thank-you, admin, webhook and cron responses carry no Access-Control headers, even for a cross-origin request", async () => {
    const app = await createApp(t.db, fakeDeps(new FakeStripe()));
    for (const [method, path] of [["GET", "/checkout/sometoken?key=k"], ["GET", "/orders/thanks?session_id=cs_x"], ["GET", "/admin/orders"], ["POST", `/webhooks/stripe/${shop.orgId}`], ["GET", "/internal/cron/sweep-checkouts"], ["GET", "/health"]]) {
      const res = await app.request(path, { method, headers: { origin: ORIGIN } });
      assert.equal(res.headers.get("access-control-allow-origin"), null, `${method} ${path}`);
      assert.equal(res.headers.get("access-control-expose-headers"), null, `${method} ${path}`);
    }
    const preflight = await app.request("/checkout/sometoken", { method: "OPTIONS", headers: { origin: ORIGIN, "access-control-request-method": "GET" } });
    assert.equal(preflight.headers.get("access-control-allow-origin"), null, "no preflight answer for a checkout page");
  });

  test("the Storefront API still answers CORS: a preflight and a real response", async () => {
    const app = await createApp(t.db, fakeDeps(new FakeStripe()));
    const path = "/api/2026-10/graphql.json";
    const preflight = await app.request(path, { method: "OPTIONS", headers: { origin: ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-shopify-storefront-access-token" } });
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /POST/);
    const real = await app.request(path, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: "{}" });
    assert.equal(real.headers.get("access-control-allow-origin"), "*");
    assert.match(real.headers.get("access-control-expose-headers") ?? "", /x-request-id/i);
  });
});

describe("G18 log redaction", () => {
  test("a real Checkout Session client secret (cs_test_<id>_secret_<token>) is redacted, and so are payment-intent, setup-intent and live ones", () => {
    for (const secret of ["cs_test_a1B2c3D4e5_secret_fidnd2h3J4k5", "cs_live_a1B2c3D4e5_secret_fidnd2h3J4k5", "pi_3Abc_secret_Xyz9", "seti_1Abc_secret_Xyz9"]) {
      const out = cleanText(`failed for ${secret} again`);
      assert.ok(!out.includes("_secret_") && !out.includes(secret), `${secret} -> ${out}`);
      assert.match(out, /failed for \[redacted\] again/);
    }
  });

  test("Resend API keys are redacted", () => {
    assert.ok(!cleanText("auth re_AbCdEf123456_GhIjKlMnOpQrStUv failed").includes("re_AbCdEf123456"));
    assert.equal(cleanText("re_ids like re_3Abc are Stripe refund ids"), "re_ids like re_3Abc are Stripe refund ids", "a short Stripe refund id is not a key");
  });

  test("the params: tail of a Drizzle message is dropped across lines, so a multi-line shipping note does not leak", () => {
    const out = cleanText("Failed query: insert into orders values ($1)\nparams: 1 Main St,\nleave at the back door,\nAda Lovelace");
    assert.ok(!/back door|Lovelace|Main St/.test(out), out);
    assert.match(out, /params: \[omitted\]/);
    assert.match(out, /Failed query/);
  });

  test("a stack that follows the params is kept; a note that imitates a stack frame without a file position is not", () => {
    const stack = "\n    at async Object.query (file:///app/src/db.ts:12:3)\n    at run (node:internal/x:1:1)";
    const kept = cleanText(`Error: Failed query: select 1\nparams: Ada,\nleave it\n    at the door${stack}`);
    assert.ok(!/leave it|the door|Ada/.test(kept), kept);
    assert.ok(kept.endsWith(stack), kept);
  });

  test("every params: block in one text goes, not only the first", () => {
    const stack = "\n    at run (file:///app/a.ts:1:1)";
    const out = cleanText(`first failure\nparams: secret-one,\nline two${stack}\nsecond failure\nparams: secret-two`);
    assert.ok(!/secret-one|secret-two|line two/.test(out), out);
    assert.equal(out.match(/params: \[omitted\]/g)?.length, 2);
  });
});

describe("G20 the cron bearer check", () => {
  const app = (secret: string) => new Hono().route("/", cronRoutes(t.db, fakeDeps(new FakeStripe()), secret));
  const get = (secret: string, authorization: string) => app(secret).request("/internal/cron/sweep-checkouts", { headers: { authorization } });

  test("a multi-byte header of the secret's length is a plain 401, never a 500, so the secret's length is not revealed", async () => {
    const secret = "s".repeat(12);
    assert.equal((await get(secret, `Bearer ${"é".repeat(12)}`)).status, 401);
    assert.equal((await get(secret, `Bearer ${"é".repeat(6)}`)).status, 401);
    assert.equal((await get(secret, `Bearer ${"x".repeat(12)}`)).status, 401);
    assert.equal((await get(secret, "")).status, 401);
  });
  test("the right secret passes the check", async () => {
    assert.notEqual((await get("right-secret", "Bearer right-secret")).status, 401);
  });
  test("no secret configured is a 503", async () => {
    assert.equal((await new Hono().route("/", cronRoutes(t.db, fakeDeps(new FakeStripe()), undefined)).request("/internal/cron/sweep-checkouts")).status, 503);
  });
});

describe("G22 variant writes take the product lock before the variant lock", () => {
  /**
   * Holds the product's row lock in one transaction and runs `write` in another. Returns whether `write` finished while the lock was
   * held, and whether `write` already held the variant's row lock while it waited (it must not: that is the AB/BA deadlock).
   */
  async function finishesWhileProductLocked(write: (tx: Parameters<Parameters<typeof t.db.transaction>[0]>[0]) => Promise<unknown>, productId: string, variantId: string) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    const holder = t.db.transaction(async (tx) => { await lockProduct(tx, shop.orgId, productId); locked(); await held; });
    await lockTaken;
    let done = false;
    const writer = t.db.transaction(async (tx) => { await write(tx); done = true; });
    await new Promise((r) => setTimeout(r, 400));
    const finished = done;
    const probe = await t.pool.connect();
    let variantHeld = false;
    try {
      await probe.query("begin");
      await probe.query("select 1 from base.cm__variants where id = $1 for update nowait", [variantId]);
    } catch (error) {
      variantHeld = (error as { code?: string }).code === "55P03";
      if (!variantHeld) throw error;
    } finally {
      await probe.query("rollback");
      probe.release();
    }
    release();
    await Promise.all([holder, writer]);
    return { finished, variantHeld };
  }
  const productOf = async (variantId: string) => (await t.db.select({ productId: variants.productId, version: variants.version }).from(variants).where(eq(variants.id, variantId)))[0];

  test("updateVariant waits on the product lock before it takes the variant lock", async () => {
    const { productId, version } = await productOf(shop.A.id);
    assert.deepEqual(await finishesWhileProductLocked((tx) => updateVariant(tx, shop.orgId, shop.A.id, version, { sku: "G22-A" } as never), productId, shop.A.id), { finished: false, variantHeld: false });
  });
  test("setStock does the same", async () => {
    const { productId, version } = await productOf(shop.A.id);
    assert.deepEqual(await finishesWhileProductLocked((tx) => setStock(tx, shop.orgId, shop.A.id, version, { onHand: 9, reason: "correction" } as never), productId, shop.A.id), { finished: false, variantHeld: false });
  });
  test("and a write that finds no variant still says 404", async () => {
    await assert.rejects(t.db.transaction((tx) => updateVariant(tx, shop.orgId, randomUUID(), 1, { sku: "x" } as never)), /Variant not found/);
  });
});

describe("G25 Stripe dashboard links follow the key's mode", () => {
  const baseFor = (key: string | undefined) => {
    const restore = useSettingsSource(() => settingsFromEnv(key ? { STRIPE_SECRET_KEY: key } : {}));
    try { return dashboardBase("00000000-0000-4000-8000-000000000001"); } finally { restore(); }
  };
  test("a test key links to /test, a live or restricted live key to the live dashboard, no key to test", () => {
    assert.equal(baseFor("sk_test_abc"), "https://dashboard.stripe.com/test");
    assert.equal(baseFor("rk_test_abc"), "https://dashboard.stripe.com/test");
    assert.equal(baseFor("sk_live_abc"), "https://dashboard.stripe.com");
    assert.equal(baseFor("rk_live_abc"), "https://dashboard.stripe.com");
    assert.equal(baseFor(undefined), "https://dashboard.stripe.com/test");
  });
  test("links are built on that base for sessions, payment intents, charges and refunds", () => {
    const live = baseFor("sk_live_abc");
    assert.equal(stripeUrl("cs_live_a1", live), "https://dashboard.stripe.com/checkout/sessions/cs_live_a1");
    assert.equal(stripeUrl("pi_3A", live), "https://dashboard.stripe.com/payments/pi_3A");
    assert.equal(stripeUrl("re_3A", live), "https://dashboard.stripe.com/refunds/re_3A");
    assert.equal(stripeUrl("cs_test_a1", baseFor(undefined)), "https://dashboard.stripe.com/test/checkout/sessions/cs_test_a1");
    assert.equal(stripeUrl("cus_1", live), null);
  });
  test("a session id that names its mode wins over the key (a test session on a live deployment still links to /test)", () => {
    assert.equal(stripeUrl("cs_test_a1", "https://dashboard.stripe.com"), "https://dashboard.stripe.com/test/checkout/sessions/cs_test_a1");
    assert.equal(stripeUrl("cs_live_a1", "https://dashboard.stripe.com/test"), "https://dashboard.stripe.com/checkout/sessions/cs_live_a1");
  });
});

describe("G28 storefront webhooks stop after a bounded number of tries and a bounded age", () => {
  const send = async (over: { attempts?: number; ageDays?: number }) => {
    const id = randomUUIDv7();
    const now = new Date();
    await t.db.insert(outbox).values({ orgId: shop.orgId, id, topic: "products/update", payload: { id: 1, handle: "tee" }, attempts: over.attempts ?? 0, createdAt: new Date(now.getTime() - (over.ageDays ?? 0) * 86_400_000) });
    return id;
  };
  const failing = (calls: string[]) => (async (url: unknown) => { calls.push(String(url)); return new Response("nope", { status: 500 }); }) as typeof fetch;
  const config = { url: "http://store.test/hook", secret: "s", shopDomain: "archway.test" };

  test("a row that has been tried 12 times, or is older than 7 days, is not claimed again; a fresh one is", async () => {
    await t.pool.query("delete from base.cm__outbox");
    const exhausted = await send({ attempts: 12 });
    const old = await send({ ageDays: 8 });
    const fresh = await send({ attempts: 11 });
    const calls: string[] = [];
    const result = await deliverOutbox(t.db, config, { fetch: failing(calls) });
    assert.equal(result.claimed, 1);
    assert.equal(calls.length, 1);
    const rows = Object.fromEntries((await t.db.select().from(outbox)).map((r) => [r.id, r.attempts]));
    assert.equal(rows[fresh], 12);
    assert.equal(rows[exhausted], 12, "untouched");
    assert.equal(rows[old], 0, "untouched");
    assert.deepEqual(await deliverOutbox(t.db, config, { fetch: failing([]), now: new Date(Date.now() + 3 * 3_600_000) }), { claimed: 0, delivered: 0, failed: 0 }, "the one that just used its last try is not claimed again");
  });
});

describe("G31 the orders cursor is bounded to what Postgres can take", () => {
  test("a cursor above int4 is a 400, not a 500", async () => {
    const KEY = testKey("hardening-cursor");
    await seedKey(t.db, shop.orgId, KEY);
    const app = new Hono();
    app.route("/", adminRoutes(t.db, {}));
    const cursor = (n: number) => Buffer.from(JSON.stringify({ n })).toString("base64url");
    const get = (n: number) => app.request(`/admin/v1/orgs/${shop.orgId}/orders?cursor=${cursor(n)}`, { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal((await get(2_147_483_648)).status, 400);
    assert.equal((await get(Number.MAX_SAFE_INTEGER)).status, 400);
    assert.equal((await get(2_147_483_647)).status, 200);
    assert.equal((await get(5)).status, 200);
  });
});
