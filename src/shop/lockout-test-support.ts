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
  type WorkerShop = { orgId: string; owner: string; plainSecrets: boolean };
  let extraWorkers: WorkerShop[] = [];
  let plainSecretsApplied = false;
  const restoreLog = setLogSink(() => {});
  const originalKey = process.env.ARCHWAY_SECRETS_KEY;
  const env = { VERCEL_ENV: "preview", STOREFRONT_ORIGIN: "https://shop.test", ARCHWAY_STOREFRONT_URL: "https://shop.test", ARCHWAY_MEDIA_DIR: ".data/media-lockout" };

  const callFor = async (id: string, key: string, method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${id}${path}`, {
      method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID() }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
  };
  const call = (method: string, path: string, body?: unknown) => callFor(orgId, owner, method, path, body);
  const storeFor = async (id: string, settings: Record<string, string>) => {
    await t.pool.query(`insert into base.cm__shop_settings (org_id, settings) values ($1, $2::jsonb)
      on conflict (org_id) do update set settings = excluded.settings`, [id, JSON.stringify(settings)]);
    invalidateShopSettings(t.db, id);
  };
  const store = (settings: Record<string, string>) => storeFor(orgId, settings);
  /** The routes a merchant needs to get out of trouble: a catalogue read, the settings read, and the PATCH that clears the value. */
  const stillAnswersFor = async (id: string, key: string, clear: Record<string, unknown>) => {
    const [products, settings] = await Promise.all([
      callFor(id, key, "GET", "/products"),
      callFor(id, key, "GET", "/settings"),
    ]);
    const fix = await callFor(id, key, "PATCH", "/settings", clear);
    return { products: products.status, settings: settings.status, fix: fix.status };
  };
  const stillAnswers = (clear: Record<string, unknown>) => stillAnswersFor(orgId, owner, clear);

  const restartApp = async () => {
    app = await createShopApp(t.db, { env }) as unknown as Hono;
  };

  before(async () => {
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    t = await testDatabase("lock");
    ({ orgId } = await seedShop(t.db));
    owner = (await createKey(t.db, { orgId, kind: "person", display: "Owner", role: "owner" })).key;
    extraWorkers = [];
    plainSecretsApplied = false;
    await restartApp();
    const secret = await call("POST", "/settings/secrets", { name: "media.s3SecretAccessKey", value: "test-secret-not-real" });
    assert.equal(secret.status, 200, JSON.stringify(secret.json));
  });
  after(async () => {
    restoreLog();
    if (originalKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = originalKey;
    await t?.drop();
  });

  const applyPlainSecretsFor = async (id: string, key: string) => {
    let set = 0;
    for (const [name, value] of Object.entries(PLAIN_SECRETS)) {
      const res = await callFor(id, key, "POST", "/settings/secrets", { name, value });
      assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.json)}`);
      set++;
    }
    assert.equal(set, Object.keys(PLAIN_SECRETS).length);
  };

  const setPlainSecrets = async () => {
    await applyPlainSecretsFor(orgId, owner);
    plainSecretsApplied = true;
  };

  const ensureWorkers = async (count: number): Promise<WorkerShop[]> => {
    while (extraWorkers.length < count - 1) {
      const shop = await seedShop(t.db);
      const key = (await createKey(t.db, { orgId: shop.orgId, kind: "person", display: "Owner", role: "owner" })).key;
      const secret = await callFor(shop.orgId, key, "POST", "/settings/secrets", { name: "media.s3SecretAccessKey", value: "test-secret-not-real" });
      assert.equal(secret.status, 200, JSON.stringify(secret.json));
      extraWorkers.push({ orgId: shop.orgId, owner: key, plainSecrets: false });
    }
    if (plainSecretsApplied) {
      await Promise.all(extraWorkers.filter(w => !w.plainSecrets).map(async (w) => {
        await applyPlainSecretsFor(w.orgId, w.owner);
        w.plainSecrets = true;
      }));
    }
    return [{ orgId, owner, plainSecrets: plainSecretsApplied }, ...extraWorkers];
  };

  const checkHostileSettings = async (base: Record<string, string> = {}) => {
    assert.ok(NAMES.length > 30, "the registry lists the settings");
    const workers = await ensureWorkers(4);
    const results = await Promise.all(workers.map(async (worker, workerIndex) => {
      const localFailures: string[] = [];
      for (let i = workerIndex; i < NAMES.length; i += workers.length) {
        const name = NAMES[i]!;
        const [group, field] = name.split(".");
        for (const value of HOSTILE) {
          await storeFor(worker.orgId, { ...base, [name]: value });
          const got = await stillAnswersFor(worker.orgId, worker.owner, { [group]: { [field]: null } });
          if (got.products !== 200 || got.settings !== 200 || got.fix !== 200) {
            localFailures.push(`${name}=${JSON.stringify(value.slice(0, 20))} -> ${JSON.stringify(got)}`);
          }
        }
      }
      return localFailures;
    }));
    assert.deepEqual(results.flat(), []);
  };

  const checkStorage = async (storage: string, configured = CONFIGURED) => {
    const base = { ...configured, "media.storage": storage };
    await store(base);
    assert.deepEqual(await stillAnswers({ media: { storage } }), { products: 200, settings: 200, fix: 200 }, "the baseline answers");
    await checkHostileSettings(base);
  };

  return { call, store, stillAnswers, restartApp, setPlainSecrets, checkHostileSettings, checkStorage };
}
