// No single Settings value can lock a merchant out of their admin (VSETCUT, 8 Dec). A per-shop setting is read while a shop's routes are
// built, so a value that throws there takes down every route of the shop, including the PATCH that would fix it. These tests go through
// the real app (createShopApp) and store the value straight in the settings row, as a value the write-time check never saw would be.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before } from "node:test";
import type { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { invalidateShopSettings, SETTING_FIELDS } from "./settings.ts";

// A builder that needs several values (the S3 adapter needs a region, a bucket and credentials) never runs when one value is stored in an empty
// row. So each hostile value is also stored in a shop that is fully configured: every storage, the SMTP mail, a transform, the server-event
// adapters and every address, with the plain secrets set through the API.
export const CONFIGURED: Record<string, string> = {
  "urls.publicUrl": "https://api.shop.test", "urls.storefrontUrl": "https://shop.test", "urls.storefrontOrigin": "https://shop.test",
  "urls.checkoutUrl": "https://pay.shop.test", "urls.shopDomain": "shop.myshopify.com",
  "checkout.ui": "hosted", "checkout.shippingCountries": "CA,US", "abandoned.afterHours": "24",
  "stripe.publishableKey": "pk_test_fixture", "stripe.settlementCurrency": "CAD",
  "email.provider": "smtp", "email.smtpHost": "smtp.example.com", "email.smtpPort": "587", "email.smtpSecurity": "starttls", "email.smtpUser": "mailer",
  "email.senderAddress": "orders@shop.test", "email.senderName": "Shop",
  "webhooks.storefrontUrl": "https://hooks.shop.test",
  "serverEvents.ga4MeasurementId": "G-TEST", "serverEvents.metaPixelId": "123", "serverEvents.tiktokPixelCode": "TTEST",
  "media.storage": "s3", "media.s3Endpoint": "https://storage.example.com", "media.s3Region": "us-east-1", "media.s3Bucket": "shop-media",
  "media.s3ForcePathStyle": "true", "media.s3PublicUrl": "https://media.shop.test", "media.s3AccessKeyId": "AKIDTEST",
  "media.cloudinaryCloudName": "demo", "media.cloudinaryApiKey": "key", "media.cloudinaryFolder": "shop",
  "media.transform": "imgproxy", "media.imgproxyUrl": "https://img.shop.test", "media.cloudflareZoneUrl": "https://cdn.shop.test",
};
const PLAIN_SECRETS: Record<string, string> = {
  "stripe.secretKey": "sk_test_fixture", "stripe.webhookSecret": "whsec_fixture", "email.resendApiKey": "re_fixture", "customer.secret": "c".repeat(40),
  "webhooks.storefrontSecret": "hook-secret", "webhooks.signingKey": "signing-key",
  "serverEvents.ga4ApiSecret": "ga4-secret", "serverEvents.metaCapiToken": "meta-token", "serverEvents.tiktokEventsToken": "tiktok-token", "serverEvents.segmentWriteKey": "segment-key",
  "media.blobToken": "vercel_blob_rw_fixture", "media.s3SecretAccessKey": "test-secret-not-real", "media.cloudinaryApiSecret": "cloud-secret",
  "media.imgproxyKey": "ab".repeat(16), "media.imgproxySalt": "cd".repeat(16),
};
const HOSTILE = ["us east", "not a url", "::", "http://", "%%", "127.0.0.1:9/x", "é", "x".repeat(2000)];
const NAMES = [...SETTING_FIELDS].filter((name) => name !== "commerce.currency" && name !== "commerce.taxMode");

export function lockoutShop() {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Hono;
  let orgId: string;
  let owner: string;
  const restoreLog = setLogSink(() => {});
  const originalKey = process.env.ARCHWAY_SECRETS_KEY;
  const env = { VERCEL_ENV: "preview", STOREFRONT_ORIGIN: "https://shop.test", ARCHWAY_STOREFRONT_URL: "https://shop.test", ARCHWAY_MEDIA_DIR: ".data/media-lockout" };

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", "idempotency-key": randomUUID() }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
  };
  const store = async (settings: Record<string, string>) => {
    await t.pool.query(`insert into base.cm__shop_settings (org_id, settings) values ($1, $2::jsonb)
      on conflict (org_id) do update set settings = excluded.settings`, [orgId, JSON.stringify(settings)]);
    invalidateShopSettings(t.db, orgId);
  };
  /** The routes a merchant needs to get out of trouble: a catalogue read, the settings read, and the PATCH that clears the value. */
  const stillAnswers = async (clear: Record<string, unknown>) => ({
    products: (await call("GET", "/products")).status,
    settings: (await call("GET", "/settings")).status,
    fix: (await call("PATCH", "/settings", clear)).status,
  });

  const restartApp = async () => {
    app = await createShopApp(t.db, { env }) as unknown as Hono;
  };

  before(async () => {
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    t = await testDatabase("lock");
    ({ orgId } = await seedShop(t.db));
    owner = (await createKey(t.db, { orgId, kind: "person", display: "Owner", role: "owner" })).key;
    await restartApp();
    const secret = await call("POST", "/settings/secrets", { name: "media.s3SecretAccessKey", value: "test-secret-not-real" });
    assert.equal(secret.status, 200, JSON.stringify(secret.json));
  });
  after(async () => {
    restoreLog();
    if (originalKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = originalKey;
    await t?.drop();
  });

  const setPlainSecrets = async () => {
    let set = 0;
    for (const [name, value] of Object.entries(PLAIN_SECRETS)) {
      const res = await call("POST", "/settings/secrets", { name, value });
      assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.json)}`);
      set++;
    }
    assert.equal(set, Object.keys(PLAIN_SECRETS).length);
  };

  const checkHostileSettings = async (base: Record<string, string> = {}) => {
    assert.ok(NAMES.length > 30, "the registry lists the settings");
    const failures: string[] = [];
    for (const name of NAMES) {
      const [group, field] = name.split(".");
      for (const value of HOSTILE) {
        await store({ ...base, [name]: value });
        const got = await stillAnswers({ [group]: { [field]: null } });
        if (got.products !== 200 || got.settings !== 200 || got.fix !== 200) failures.push(`${name}=${JSON.stringify(value.slice(0, 20))} -> ${JSON.stringify(got)}`);
      }
    }
    assert.deepEqual(failures, []);
  };

  const checkStorage = async (storage: string, configured = CONFIGURED) => {
    const base = { ...configured, "media.storage": storage };
    await store(base);
    assert.deepEqual(await stillAnswers({ media: { storage } }), { products: 200, settings: 200, fix: 200 }, "the baseline answers");
    await checkHostileSettings(base);
  };

  return { call, store, stillAnswers, restartApp, setPlainSecrets, checkHostileSettings, checkStorage };
}
