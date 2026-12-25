// No stored Settings value of ANY type locks a merchant out (VSETCUT2, 8 Dec). lockout.test.ts covers hostile text. This file covers what a text-only
// check cannot: a stored value that is not text at all (a number, a boolean, null, an object, an array), a key no setting has, and a secret that cannot
// be opened. Each is put straight in the database, as a value the write-time check never saw would be, and the real app (createShopApp) must still
// answer the routes a merchant needs to get out of trouble: the catalogue, the settings read (both reads), and the PATCH that fixes it. A value like that
// reads as unset, the settings reads say it is not in use, and checkout links built from the URLs are the same on the storefront path and the engine path.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { shops } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { mediaStorageFor, imageTransformFor } from "../storage/config.ts";
import { expandSettings, invalidateShopSettings, SECRET_FIELDS, SETTING_FIELDS } from "./settings.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("a stored setting of any type never locks the admin", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Hono;
  let A: Shop;
  let orgId: string;
  let owner: string;
  const stripe = new FakeStripe();
  const restoreLog = setLogSink(() => {});
  const originalKey = process.env.ARCHWAY_SECRETS_KEY;
  const env = { VERCEL_ENV: "preview", ARCHWAY_MEDIA_DIR: ".data/media-lockout-types" };

  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", "idempotency-key": randomUUID(), ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
  };
  // The Admin checks its session and signs out on every request (src/admin/admin-sessions.ts): neither reads the shop's settings, so during a
  // settings fault both answer, and a signed-out session is still refused. Without them the merchant could not reach the repair screens.
  const sessionStillAnswers = async () => {
    const live = { "x-archway-admin-session": randomUUID().replaceAll("-", "") };
    const ended = { "x-archway-admin-session": randomUUID().replaceAll("-", "") };
    assert.equal((await call("GET", "/session", undefined, live)).status, 204, "GET /session");
    assert.equal((await call("POST", "/session/sign-out", { expiresAt: Date.now() + 3_600_000 }, ended)).status, 204, "POST /session/sign-out");
    assert.equal((await call("GET", "/session", undefined, ended)).status, 401, "a signed-out session is still refused");
  };
  const storeRaw = async (json: string) => {
    await t.pool.query(`insert into base.cm__shop_settings (org_id, settings) values ($1, $2::jsonb) on conflict (org_id) do update set settings = excluded.settings`, [orgId, json]);
    invalidateShopSettings(t.db, orgId);
  };
  const store = (settings: Record<string, unknown>) => storeRaw(JSON.stringify(settings));
  /** The routes a merchant needs to get out of trouble. The two settings reads must answer too: the admin pages are built from them. */
  const stillAnswers = async (clear: Record<string, unknown>) => ({
    products: (await call("GET", "/products")).status,
    settings: (await call("GET", "/settings")).status,
    page: (await call("GET", "/settings-pages/hosting")).status,
    fix: (await call("PATCH", "/settings", clear)).status,
  });
  const ANSWERING = { products: 200, settings: 200, page: 200, fix: 200 };
  const cartCreate = async () => {
    const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": "token-types" },
      body: JSON.stringify({ query: `mutation($i: CartInput!) { cartCreate(input: $i) { cart { checkoutUrl } userErrors { message } } }`, variables: { i: { lines: [{ merchandiseId: A.B.gid, quantity: 1 }] } } }),
    });
    const json: any = await res.json().catch(() => ({}));
    return { status: res.status, url: json?.data?.cartCreate?.cart?.checkoutUrl as string | undefined };
  };

  const CONFIGURED: Record<string, string> = {
    "urls.publicUrl": "https://api.shop.test", "urls.storefrontUrl": "https://shop.test", "urls.storefrontOrigin": "https://shop.test",
    "urls.checkoutUrl": "https://pay.shop.test", "urls.shopDomain": "shop.myshopify.com", "checkout.ui": "hosted", "checkout.shippingCountries": "CA,US", "abandoned.afterHours": "24",
    "stripe.publishableKey": "pk_test_fixture", "stripe.settlementCurrency": "CAD", "email.provider": "smtp", "email.smtpHost": "smtp.example.com", "email.smtpPort": "587",
    "email.smtpSecurity": "starttls", "email.smtpUser": "mailer", "email.senderAddress": "orders@shop.test", "email.senderName": "Shop", "webhooks.storefrontUrl": "https://hooks.shop.test",
    "serverEvents.ga4MeasurementId": "G-TEST", "serverEvents.metaPixelId": "123", "serverEvents.tiktokPixelCode": "TTEST",
    "media.storage": "s3", "media.s3Endpoint": "https://storage.example.com", "media.s3Region": "us-east-1", "media.s3Bucket": "shop-media", "media.s3ForcePathStyle": "true",
    "media.s3PublicUrl": "https://media.shop.test", "media.s3AccessKeyId": "AKIDTEST", "media.cloudinaryCloudName": "demo", "media.cloudinaryApiKey": "key", "media.cloudinaryFolder": "shop",
    "media.transform": "imgproxy", "media.imgproxyUrl": "https://img.shop.test", "media.cloudflareZoneUrl": "https://cdn.shop.test",
  };
  const SECRETS: Record<string, string> = {
    "stripe.secretKey": "sk_test_fixture", "stripe.webhookSecret": "whsec_fixture", "email.resendApiKey": "re_fixture", "customer.secret": "c".repeat(40),
    "webhooks.storefrontSecret": "hook-secret", "webhooks.signingKey": "signing-key", "media.blobToken": "vercel_blob_rw_fixture", "media.s3SecretAccessKey": "test-secret-not-real",
    "media.cloudinaryApiSecret": "cloud-secret", "media.imgproxyKey": "ab".repeat(16), "media.imgproxySalt": "cd".repeat(16),
  };
  const NAMES = [...SETTING_FIELDS].filter((n) => n !== "commerce.currency" && n !== "commerce.taxMode");
  /** Every JSON type a text setting is not. */
  const TYPES: unknown[] = [1, 0, -1, true, false, null, {}, [], { a: "b" }, ["https://x.test"], 1e308];

  before(async () => {
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    t = await testDatabase("lty");
    A = await seedShop(t.db);
    orgId = A.orgId;
    await t.db.update(shops).set({ storefrontTokenSha256: sha("token-types") }).where(eq(shops.orgId, orgId));
    owner = (await createKey(t.db, { orgId, kind: "person", display: "Owner", role: "owner" })).key;
    app = await createShopApp(t.db, { env, forShop(_o, checkout) { checkout.stripe = stripe; } }) as unknown as Hono;
    for (const [name, value] of Object.entries(SECRETS)) assert.equal((await call("POST", "/settings/secrets", { name, value })).status, 200, name);
  });
  after(async () => {
    restoreLog();
    if (originalKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = originalKey;
    await t?.drop();
  });

  test("a value of any JSON type in any one setting, in a bare shop and in a fully configured one, leaves the admin answering and is reported as not in use", async () => {
    const runBase = async (label: string, base: Record<string, string>) => {
      const shop = label === "bare" ? A : await seedShop(t.db);
      const id = shop.orgId;
      const key = label === "bare" ? owner : (await createKey(t.db, { orgId: id, kind: "person", display: "Owner", role: "owner" })).key;
      const callShop = async (method: string, path: string, body?: unknown) => {
        const res = await app.request(`/admin/v1/orgs/${id}${path}`, {
          method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID() },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status };
      };
      if (label !== "bare") {
        for (const [name, value] of Object.entries(SECRETS)) assert.equal((await callShop("POST", "/settings/secrets", { name, value })).status, 200, name);
      }
      const localFailures: string[] = [];
      for (const name of NAMES) {
        const [group, field] = name.split(".");
        for (const value of TYPES) {
          await t.pool.query(`insert into base.cm__shop_settings (org_id, settings) values ($1, $2::jsonb) on conflict (org_id) do update set settings = excluded.settings`, [id, JSON.stringify({ ...base, [name]: value })]);
          invalidateShopSettings(t.db, id);
          const [products, settings, page] = await Promise.all([
            callShop("GET", "/products"),
            callShop("GET", "/settings"),
            callShop("GET", "/settings-pages/hosting"),
          ]);
          const fix = await callShop("PATCH", "/settings", { [group]: { [field]: null } });
          const got = { products: products.status, settings: settings.status, page: page.status, fix: fix.status };
          if (JSON.stringify(got) !== JSON.stringify(ANSWERING)) localFailures.push(`${label} ${name}=${JSON.stringify(value)} -> ${JSON.stringify(got)}`);
        }
      }
      return localFailures;
    };
    const results = await Promise.all([
      runBase("bare", {}),
      runBase("s3", CONFIGURED),
      runBase("cloudinary", { ...CONFIGURED, "media.storage": "cloudinary", "media.transform": "cloudinary" }),
    ]);
    assert.deepEqual(results.flat(), []);
  });

  test("the settings reads leave a value that is not text out of `settings`, and say it is not in use", async () => {
    await store({ "urls.publicUrl": 0, "email.provider": ["smtp"], "media.s3Region": { a: 1 }, "checkout.ui": "hosted" });
    const read = await call("GET", "/settings");
    assert.equal(read.status, 200);
    for (const [group, field] of [["urls", "publicUrl"], ["email", "provider"], ["media", "s3Region"]]) assert.equal(read.json.settings?.[group]?.[field], undefined, `${group}.${field} is not echoed`);
    assert.equal(read.json.settings.checkout.ui, "hosted");
    assert.deepEqual(read.json.ignored, { "urls.publicUrl": "invalid", "email.provider": "invalid", "media.s3Region": "invalid" });
    const page = await call("GET", "/settings-pages/hosting");
    assert.equal(page.status, 200);
    assert.equal(page.json.settings["urls.publicUrl"], null, "the page shows a stored non-text value as empty");
    assert.equal(page.json.ignored["urls.publicUrl"], "invalid");
    assert.ok(page.json.status?.health, "the page still has its status");
    // Fixing it through the settings API clears the mark.
    assert.equal((await call("PATCH", "/settings", { urls: { publicUrl: "https://api.shop.test" } })).status, 200);
    assert.equal((await call("GET", "/settings")).json.ignored["urls.publicUrl"], undefined);
  });

  test("a stored URL that does not parse is shown, so it can be corrected, and is marked not in use", async () => {
    await store({ "urls.storefrontUrl": "shop.test", "urls.checkoutUrl": "ftp://pay.shop.test", "urls.publicUrl": "https://api.shop.test" });
    const read = await call("GET", "/settings");
    assert.equal(read.json.settings.urls.storefrontUrl, "shop.test");
    assert.deepEqual(read.json.ignored, { "urls.storefrontUrl": "invalid", "urls.checkoutUrl": "invalid" });
    const page = await call("GET", "/settings-pages/hosting");
    assert.deepEqual(page.json.ignored, { "urls.storefrontUrl": "invalid", "urls.checkoutUrl": "invalid" });
  });

  test("an unknown or legacy key in the row, or a secret's name in it, leaves the admin answering, acts as nothing and shows no value", async () => {
    for (const json of ['{"checkout.marketingOptIn":"true"}', '{"legacy.field":"x"}', '{"media":"x"}', '{"":"x"}', '{"__proto__":"x"}', '{"constructor":"x"}', '{"urls.publicUrl.x":"x"}', '{"stripe.secretKey":"sk_test_leak"}']) {
      await storeRaw(json);
      assert.deepEqual(await stillAnswers({ media: { storage: null } }), ANSWERING, json);
      const read = await call("GET", "/settings");
      assert.equal(JSON.stringify(read.json).includes("sk_test_leak"), false, "no value leaks");
      // The key "__proto__" is not an own property once the row is read back by the driver, so there is nothing to mark.
      assert.equal(Object.keys(read.json.ignored).length, json.includes("__proto__") ? 0 : 1, `${json} is marked: ${JSON.stringify(read.json.ignored)}`);
    }
    await storeRaw('{"stripe.secretKey":"sk_test_leak"}');
    // A secret's name in the plain row does not act as the secret: payments read the sealed value only.
    await t.pool.query(`delete from base.cm__shop_secrets where org_id = $1 and name = 'stripe.secretKey'`, [orgId]);
    invalidateShopSettings(t.db, orgId);
    assert.equal((await call("GET", "/settings-pages/payment-provider")).json.status.mode, null);
    assert.equal((await call("POST", "/settings/secrets", { name: "stripe.secretKey", value: SECRETS["stripe.secretKey"] })).status, 200);
  });

  test("a failure while the shop's routes are built leaves the routes that repair settings answering; every other route fails", async () => {
    // A builder that throws for a setting no sweep found (lesson 41). The test seam forShop stands in for it: it runs while the routes are built.
    let broken = false;
    const normal = app;
    app = await createShopApp(t.db, { env, forShop() { if (broken) throw new Error("a builder blew up"); } }) as unknown as Hono;
    try {
      await store({});
      broken = true;
      assert.equal((await call("GET", "/products")).status, 500, "an ordinary route fails: nothing about the shop can be trusted");
      assert.equal((await call("GET", "/settings")).status, 200, "GET /settings");
      assert.equal((await call("GET", "/settings-pages/hosting")).status, 200, "GET /settings-pages/:page");
      assert.equal((await call("PATCH", "/settings", { media: { storage: null } })).status, 200, "PATCH /settings");
      await sessionStillAnswers();
      broken = false;
      assert.equal((await call("GET", "/products")).status, 200, "and the shop is back as soon as the builder works");
    } finally {
      broken = false;
      app = normal;
    }
  });

  describe("a secret that cannot be opened", () => {
    const secretRows = () => t.pool.query(`select name from base.cm__shop_secrets where org_id = $1`, [orgId]);
    const garble = (name: string) => t.pool.query(`update base.cm__shop_secrets set ciphertext = $3 where org_id = $1 and name = $2`, [orgId, name, Buffer.from("garbage-garbage-garbage-garbage-garbage").toString("base64")]);
    before(async () => { await store({}); assert.ok((await secretRows()).rows.length >= 10); });

    test("garbled ciphertext, a key id the keyring does not have, or a name no setting has: the admin answers, the secret reads as unset and is marked", async () => {
      await garble("media.imgproxySalt");
      await t.pool.query(`update base.cm__shop_secrets set key_id = 'gone' where org_id = $1 and name = 'media.imgproxyKey'`, [orgId]);
      await t.pool.query(`insert into base.cm__shop_secrets (org_id, name, key_id, ciphertext) select org_id, 'legacy.secret', key_id, ciphertext from base.cm__shop_secrets where org_id = $1 and name = 'stripe.secretKey'`, [orgId]);
      invalidateShopSettings(t.db, orgId);
      assert.deepEqual(await stillAnswers({ media: { storage: null } }), ANSWERING);
      const read = await call("GET", "/settings");
      assert.deepEqual(read.json.ignored, { "media.imgproxySalt": "unreadable", "media.imgproxyKey": "unreadable", "legacy.secret": "unknown" });
      assert.equal(read.json.secrets["media.imgproxySalt"], true, "the row is there, and can be replaced");
      assert.equal((await call("GET", "/settings-pages/media")).json.ignored["media.imgproxySalt"], "unreadable");
      // The secrets that can be opened still work: the shop's Stripe account is still connected.
      assert.equal((await call("GET", "/settings-pages/payment-provider")).json.status.mode, "test");
    });

    test("replacing an unreadable secret works, and is how a merchant fixes it", async () => {
      assert.equal((await call("POST", "/settings/secrets", { name: "media.imgproxySalt", value: "cd".repeat(16) })).status, 200);
      assert.equal((await call("POST", "/settings/secrets", { name: "media.imgproxyKey", value: "ab".repeat(16) })).status, 200);
      invalidateShopSettings(t.db, orgId);
      assert.deepEqual((await call("GET", "/settings")).json.ignored, { "legacy.secret": "unknown" });
      await t.pool.query(`delete from base.cm__shop_secrets where org_id = $1 and name = 'legacy.secret'`, [orgId]);
    });

    test("an unreadable Stripe webhook secret reads as unset: the webhook refuses, it does not accept an unsigned event", async () => {
      await garble("stripe.webhookSecret");
      invalidateShopSettings(t.db, orgId);
      assert.deepEqual(await stillAnswers({ media: { storage: null } }), ANSWERING);
      const res = await app.request(`/webhooks/stripe/${orgId}`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=00" }, body: "{}" });
      assert.equal(res.status, 503, "not configured: refused, never accepted");
      assert.equal((await call("POST", "/settings/secrets", { name: "stripe.webhookSecret", value: SECRETS["stripe.webhookSecret"] })).status, 200);
    });

    test("no secrets key on the server: the settings reads, the fixing PATCH and the secrets route still answer (the key is a deployment fault, not the shop's)", async () => {
      const key = process.env.ARCHWAY_SECRETS_KEY;
      try {
        delete process.env.ARCHWAY_SECRETS_KEY;
        invalidateShopSettings(t.db, orgId);
        assert.equal((await call("GET", "/settings")).status, 200, "GET /settings");
        assert.equal((await call("GET", "/settings-pages/hosting")).status, 200, "GET /settings-pages/:page");
        assert.equal((await call("PATCH", "/settings", { media: { storage: null } })).status, 200, "PATCH /settings");
        const set = await call("POST", "/settings/secrets", { name: "media.imgproxySalt", value: "cd".repeat(16) });
        assert.ok(set.status >= 400 && set.status < 600, "the secrets route is reached; it says why it cannot seal");
        assert.notEqual(set.status, 404);
        // There is no route that deletes a secret, so a DELETE is not a 500 from the shop's set-up.
        assert.notEqual((await call("DELETE", "/settings/secrets/media.imgproxySalt")).status, 500);
        await sessionStillAnswers();
      } finally {
        process.env.ARCHWAY_SECRETS_KEY = key;
        invalidateShopSettings(t.db, orgId);
      }
      assert.deepEqual(await stillAnswers({ media: { storage: null } }), ANSWERING, "back to normal once the key is back");
    });
  });

  describe("the checkout address", () => {
    const lastReturn = () => ([...stripe.sessions.values()].at(-1)?.params as Record<string, any> | undefined)?.return_url as string | undefined;

    test("urls.checkoutUrl is an origin: a path, a query or a fragment is refused at write time, an origin is accepted", async () => {
      for (const value of ["https://pay.shop.test/sub", "https://pay.shop.test/sub/path?x=1", "https://pay.shop.test?x=1", "https://pay.shop.test/#frag", "https://pay.shop.test?", "https://pay.shop.test#", "https://pay.shop.test/a/../b"]) {
        const refused = await call("PATCH", "/settings", { urls: { checkoutUrl: value } });
        assert.equal(refused.status, 400, `${value}: ${JSON.stringify(refused.json)}`);
        assert.match(JSON.stringify(refused.json), /"checkoutUrl"/);
      }
      for (const value of ["https://pay.shop.test", "https://pay.shop.test/", "http://127.0.0.1:3000", "https://PAY.shop.test:8443"]) {
        const accepted = await call("PATCH", "/settings", { urls: { checkoutUrl: value } });
        assert.equal(accepted.status, 200, `${value}: ${JSON.stringify(accepted.json)}`);
      }
      assert.equal((await call("PATCH", "/settings", { urls: { checkoutUrl: null } })).status, 200);
    });

    test("a stored checkoutUrl with a path or query still gives checkout links on its origin, on the storefront path and for Stripe's return address", async () => {
      await store({ "urls.publicUrl": "https://api.shop.test", "urls.storefrontUrl": "https://shop.test", "urls.checkoutUrl": "https://pay.shop.test/sub?x=1", "stripe.publishableKey": "pk_test_fixture" });
      const cart = await cartCreate();
      assert.equal(cart.status, 200);
      assert.match(cart.url ?? "", /^https:\/\/pay\.shop\.test\/checkouts\/cn\/[^/?]+\?key=/, cart.url);
      const u = new URL(cart.url!);
      const page = await app.request(`${u.pathname}${u.search}`);
      assert.equal(page.status, 200, "the link opens the checkout");
      assert.match(lastReturn() ?? "", /^https:\/\/pay\.shop\.test\/orders\/thanks\?session_id=/, "Stripe returns to the same origin");
      assert.equal((await call("GET", "/settings")).json.ignored["urls.checkoutUrl"], undefined, "it is used (by its origin), so it is not marked");
    });

    test("an address that does not parse is skipped the same way on the storefront path and the engine path: both fall to the next address", async () => {
      for (const [urls, expected] of [
        [{ "urls.publicUrl": "https://api.shop.test", "urls.storefrontUrl": "https://shop.test", "urls.checkoutUrl": "not a url" }, "https://shop.test"],
        [{ "urls.publicUrl": "https://api.shop.test", "urls.storefrontUrl": "shop.test", "urls.checkoutUrl": "ftp://pay.shop.test" }, "https://api.shop.test"],
        [{ "urls.publicUrl": "api.shop.test", "urls.storefrontUrl": "shop.test" }, "http://127.0.0.1:4318"],
        [{ "urls.publicUrl": "https://api.shop.test", "urls.storefrontUrl": 5, "urls.checkoutUrl": ["https://pay.shop.test"] }, "https://api.shop.test"],
      ] as const) {
        await store({ ...urls, "stripe.publishableKey": "pk_test_fixture" });
        const cart = await cartCreate();
        assert.equal(cart.status, 200, JSON.stringify(urls));
        assert.ok(cart.url?.startsWith(`${expected}/checkouts/cn/`), `${JSON.stringify(urls)} -> ${cart.url}`);
        // The engine path: opening the link starts the checkout with the settings loadShopSettings read, and Stripe's return address names the same origin.
        const u = new URL(cart.url!);
        assert.equal((await app.request(`${u.pathname}${u.search}`)).status, 200, JSON.stringify(urls));
        assert.ok((lastReturn() ?? "").startsWith(`${expected}/orders/thanks?`), `${JSON.stringify(urls)} -> ${lastReturn()}`);
      }
    });
  });
});

describe("the readers that run while a shop's routes are built never throw on a value that is not text", () => {
  test("expandSettings drops a value that is not text or a key it does not know, and keeps the rest", () => {
    const settings = expandSettings({
      "urls.publicUrl": 0, "urls.storefrontUrl": ["https://x.test"], "urls.checkoutUrl": "https://pay.shop.test/sub?x=1", "checkout.shippingCountries": true,
      "media.storage": null, "email.provider": { a: 1 }, "stripe.secretKey": 7, "legacy.thing": "x", "__proto__": "x", "constructor": "x", "checkout.ui": "hosted",
    } as unknown as Record<string, unknown>);
    assert.equal(settings.urls.publicUrl, undefined);
    assert.equal(settings.urls.storefrontUrl, undefined);
    assert.equal(settings.urls.checkoutUrl, "https://pay.shop.test/sub?x=1", "a URL that parses is kept as text; checkout links use its origin");
    assert.equal(settings.checkout.shippingCountries, undefined);
    assert.equal(settings.media.storage, undefined);
    assert.equal(settings.email.provider, undefined);
    assert.equal(settings.stripe.secretKey, undefined);
    assert.equal(settings.checkout.ui, "hosted");
    assert.ok(![...SECRET_FIELDS].some((name) => name === "legacy.thing"));
  });

  test("the media readers answer with a storage that refuses uploads or a plain transform when a value is not text", () => {
    for (const bad of [1, true, {}, ["x"], null]) {
      const shop = { storage: bad, transform: bad, s3Region: bad, blobToken: bad } as never;
      assert.doesNotThrow(() => mediaStorageFor(shop, {}), JSON.stringify(bad));
      assert.doesNotThrow(() => imageTransformFor(shop, {}), JSON.stringify(bad));
    }
  });
});
