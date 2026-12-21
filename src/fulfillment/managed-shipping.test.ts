// Archway Shipping's managed mode through the admin API and the platform webhook, against local fakes only: a ReferralCustomer transport injected as
// `fetch`, and the node:http EasyPost of src/fulfillment/label-test-support.ts, where each child key is an account of its own.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { shippingAccounts, shippingLabelLedger, shops, shopSecrets } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";
import { expandSettings, loadShopSettings, useSettingsSource } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { shippingWebhookRoutes } from "../webhooks/shipping.ts";
import { platformFee } from "./label-ledger.ts";
import { startLabelProviders } from "./label-test-support.ts";
import { managedShippingConfig } from "./managed-shipping.ts";
import { carrierPortsFromSettings, ratePortFromSettings } from "./shop-ports.ts";

const providers = await startLabelProviders();
after(() => providers.close());
const WEBHOOK_SECRET = "platform-webhook-secret";
const PLATFORM_KEY = "EZAKplatform-only-key";

test("the deployment offers managed shipping only when it is on, has a platform key and names EasyPost, and its markup is 0 to 5000", () => {
  const on = { ARCHWAY_SHIPPING_ENABLED: "1", ARCHWAY_SHIPPING_PLATFORM_KEY: "k" };
  assert.deepEqual(managedShippingConfig(on), { platformKey: "k", mode: "test", markupBps: 0 });
  assert.deepEqual(managedShippingConfig({ ...on, ARCHWAY_ALLOW_LIVE_PAYMENTS: "1", ARCHWAY_SHIPPING_MARKUP_BPS: "250" }), { platformKey: "k", mode: "live", markupBps: 250 });
  assert.equal(managedShippingConfig({ ...on, ARCHWAY_ALLOW_LIVE_PAYMENTS: "true" })?.mode, "test");
  for (const off of [{ ARCHWAY_SHIPPING_ENABLED: "true" }, { ARCHWAY_SHIPPING_PLATFORM_KEY: " " }, { ARCHWAY_SHIPPING_PROVIDER: "other" }]) assert.equal(managedShippingConfig({ ...on, ...off }), null);
  for (const markup of ["5001", "-1", "2.5"]) assert.throws(() => managedShippingConfig({ ...on, ARCHWAY_SHIPPING_MARKUP_BPS: markup }), /0 to 5000/);
});

test("the platform fee is the markup rounded half up, and only where the platform pays for the postage", () => {
  const fee = (cost: bigint, markupBps: number, billingMode: "merchant_wallet" | "platform_consolidated" = "platform_consolidated") => platformFee(cost, { billingMode, markupBps });
  for (const [cost, bps] of [[610n, 500], [1n, 4999], [1n, 5000], [9007199254740993n, 333], [0n, 500]] as const) assert.equal(fee(cost, bps), (cost * BigInt(bps) + 5000n) / 10000n);
  assert.deepEqual([fee(610n, 0), fee(610n, 500, "merchant_wallet")], [0n, 0n]);
});

test("the managed provider needs its own sealed key, and the platform's carrier accounts apply only when the shop names none", async () => {
  const account = providers.account("easypost");
  const opts = { baseUrls: providers.baseUrls, env: { ARCHWAY_SHIPPING_CARRIER_IDS: "ca_platform1, ca_platform2" } };
  const settings = (extra: Record<string, string>) => expandSettings({ "shipping.rateProvider": "archway_shipping", "shipping.trackingProvider": "archway_shipping", ...extra });
  assert.equal(ratePortFromSettings(settings({ "shipping.easypostApiKey": account.key }), opts), null, "the shop's own EasyPost key never stands in");
  assert.deepEqual(carrierPortsFromSettings(settings({ "shipping.easypostApiKey": account.key }), opts), {});
  const managed = { "shipping.archwayManagedApiKey": account.key };
  assert.ok(Object.keys(carrierPortsFromSettings(settings(managed), opts)).length);
  const address = { address1: "1 Main St", city: "Toronto", provinceCode: "ON", zip: "M5V 1A1", countryCode: "CA" };
  const asked = async (values: Record<string, string>) => {
    const port = ratePortFromSettings(expandSettings(values), opts)!;
    await port.quoteRates({ origin: address as never, destination: address as never, parcels: [{ weightGrams: 100 }], currency: "CAD" });
    return [port.provider, account.state.requests.at(-1)!.body.shipment.carrier_accounts];
  };
  const base = { "shipping.rateProvider": "archway_shipping", ...managed };
  assert.deepEqual(await asked(base), ["archway_shipping", ["ca_platform1", "ca_platform2"]]);
  assert.deepEqual(await asked({ ...base, "shipping.rateCarrierIds": "ca_own" }), ["archway_shipping", ["ca_own"]]);
  assert.deepEqual(await asked({ "shipping.rateProvider": "easypost", "shipping.easypostApiKey": account.key }), ["easypost", undefined], "a BYOK shop never gets the platform's");
});

describe("an owner enables, uses and disables managed shipping", () => {
  let w: OrderWorld;
  const env: NodeJS.ProcessEnv = { ARCHWAY_SHIPPING_ENABLED: "1", ARCHWAY_SHIPPING_PLATFORM_KEY: PLATFORM_KEY, ARCHWAY_SHIPPING_MARKUP_BPS: "500", ARCHWAY_SHIPPING_WEBHOOK_SECRET: WEBHOOK_SECRET };
  const logs: string[] = [];
  const secrets: string[] = [PLATFORM_KEY];
  let restoreLog: () => void;
  let restoreSettings: () => void;
  let savedLive: string | undefined;
  let savedKek: string | undefined;
  type Child = { id: string; test: ReturnType<typeof providers.account>; live: ReturnType<typeof providers.account> };
  const children: Child[] = [];
  let answer: "ok" | "taken" | "down" = "ok";
  let asked: Json[] = [];
  const referral = (async (url: URL, init: RequestInit) => {
    assert.equal(String(url), "https://api.easypost.com/v2/referral_customers");
    assert.equal((init.headers as Json).authorization, "Basic " + Buffer.from(PLATFORM_KEY + ":").toString("base64"));
    asked.push(JSON.parse(String(init.body)));
    if (answer === "taken") return Response.json({ error: { code: "USER.EMAIL.TAKEN", message: "taken" } }, { status: 422 });
    if (answer === "down") throw new Error("socket closed");
    const child = { id: "user_" + randomUUID().replaceAll("-", ""), test: providers.account("easypost"), live: providers.account("easypost") };
    children.push(child);
    secrets.push(child.test.key, child.live.key);
    return Response.json({ id: child.id, object: "User", api_keys: [{ mode: "test", key: child.test.key }, { mode: "production", key: child.live.key }] }, { status: 201 });
  }) as unknown as typeof fetch;
  let hooks: ReturnType<typeof shippingWebhookRoutes>;
  let staff: string;

  before(async () => {
    savedLive = process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS;
    delete process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS;
    savedKek = process.env.ARCHWAY_SECRETS_KEY;
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    w = await orderWorld("managed_ship", { rateOptions: { baseUrls: providers.baseUrls }, managedShipping: { env, fetch: referral } });
    restoreLog = setLogSink((line) => logs.push(line));
    restoreSettings = useSettingsSource(() => current);
    hooks = shippingWebhookRoutes(w.t.db, undefined, undefined, undefined, () => ({ env }));
    staff = testKey("managed-staff");
    await seedKey(w.t.db, w.shop.orgId, staff, "staff");
    await w.t.pool.query(`update base.cm__locations set address = '{"address1":"500 King St W","city":"Toronto","provinceCode":"ON","zip":"M5V 1L9","countryCode":"CA"}' where org_id = $1`, [w.shop.orgId]);
    await w.t.pool.query("update base.cm__variants set weight_grams = 250, length_mm = 300, width_mm = 200, height_mm = 40 where org_id = $1", [w.shop.orgId]);
  });
  after(async () => {
    if (savedLive === undefined) delete process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS; else process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS = savedLive;
    if (savedKek === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = savedKek;
    restoreLog();
    restoreSettings();
    await w.done();
  });

  const post = async (action: "enable" | "disable", body: Json = {}, status = 200, key?: string, idempotencyKey: string | null = randomUUID()) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/shipping/managed/${action}`, {
      method: "POST", body: JSON.stringify(body),
      headers: { authorization: `Bearer ${key ?? ownerKey}`, "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
    });
    const json = await res.json() as Json;
    assert.equal(res.status, status, JSON.stringify(json));
    return json;
  };
  const ownerKey = testKey("managed-owner");
  before(async () => { await seedKey(w.t.db, w.shop.orgId, ownerKey); });
  const setLive = (on: boolean) => { for (const e of [env, process.env]) if (on) e.ARCHWAY_ALLOW_LIVE_PAYMENTS = "1"; else delete e.ARCHWAY_ALLOW_LIVE_PAYMENTS; };
  const status = () => ok("GET", "/shipping/managed", undefined);
  /** In-process tests read settings from a source; this one is the shop's stored settings, loaded before every call. */
  let current: ShopSettings = expandSettings({});
  const settings = async () => (current = await loadShopSettings(w.t.db, w.shop.orgId));
  const admin = async (method: string, path: string, body?: unknown) => { await settings(); return w.admin(method, path, body); };
  const ok = async (method: string, path: string, body: unknown, status = 200) => { await settings(); return w.ok(method, path, body, status); };
  const accounts = () => w.t.db.select().from(shippingAccounts).where(eq(shippingAccounts.orgId, w.shop.orgId)).orderBy(shippingAccounts.createdAt);
  const ledger = async (labelId: string) => (await w.t.db.select().from(shippingLabelLedger).where(and(eq(shippingLabelLedger.orgId, w.shop.orgId), eq(shippingLabelLedger.shippingLabelId, labelId))).orderBy(shippingLabelLedger.createdAt))
    .map((e) => [e.entryType, e.billingMode, e.carrierCostMinor, e.platformFeeMinor, e.billedMinor, e.currency, e.providerReference]);
  const buy = async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { provider, rates: [rate] } = await ok("POST", `/orders/${order.number}/shipping-labels/rates`, {});
    const { label } = await ok("POST", `/orders/${order.number}/shipping-labels`, { rateId: rate.rateId, shipmentId: rate.shipmentId }, 201);
    return { provider, label, order };
  };
  const push = async (event: Json, { secret = WEBHOOK_SECRET, provider = "easypost" } = {}) => {
    const body = JSON.stringify(event);
    const res = await hooks.request(`/webhooks/shipping/platform/${provider}`, {
      method: "POST", body, headers: { "content-type": "application/json", "x-hmac-signature": "hmac-sha256-hex=" + createHmac("sha256", secret).update(body).digest("hex") },
    });
    return { status: res.status, json: await res.json() as Json };
  };

  test("before it is enabled: the status says so, and neither the setting nor the key can be set by hand", async () => {
    assert.deepEqual(await status(), { available: true, mode: "test", account: null, rates: false, tracking: false });
    for (const field of ["rateProvider", "trackingProvider"]) {
      const res = await admin("PATCH", "/settings", { shipping: { [field]: "archway_shipping" } });
      assert.equal(res.status, 409, JSON.stringify(res.json));
    }
    assert.equal((await admin("POST", "/settings/secrets", { name: "shipping.archwayManagedApiKey", value: "EZTKmine" })).status, 400);
    assert.equal((await settings()).shipping.rateProvider, undefined);
  });

  test("only an owner's own key with an Idempotency-Key may enable, and a shop with no phone, a refusal or an outage opens nothing", async () => {
    await post("enable", {}, 403, staff);
    await post("disable", {}, 403, staff);
    await post("enable", {}, 400, undefined, null);
    await post("enable", { mode: "live" }, 400);
    await post("enable", { rates: "yes" }, 400);
    const missing = await post("enable", {}, 409);
    assert.match(JSON.stringify(missing), /email and phone/);
    assert.equal(asked.length, 0);
    await w.t.db.update(shops).set({ name: "Maple Inc", contactEmail: "owner@maple.example", address: { phone: "+14165550100" } }).where(eq(shops.orgId, w.shop.orgId));
    answer = "taken";
    assert.match(JSON.stringify(await post("enable", {}, 422)), /USER\.EMAIL\.TAKEN/);
    answer = "down";
    await post("enable", {}, 502);
    answer = "ok";
    env.ARCHWAY_SHIPPING_ENABLED = "0";
    await post("enable", {}, 503);
    env.ARCHWAY_SHIPPING_ENABLED = "1";
    assert.deepEqual([await accounts(), children.length], [[], 0]);
  });

  test("enabling opens one test account as a merchant wallet, seals its keys, replaces a BYOK provider and reports what it replaced", async () => {
    await ok("POST", "/settings/secrets", { name: "shipping.easypostApiKey", value: "EZAKbyok" });
    await ok("PATCH", "/settings", { shipping: { rateProvider: "easypost", rateCarrierIds: "ca_mine" } });
    asked = [];
    const done = await post("enable");
    assert.deepEqual(asked, [{ user: { name: "Maple Inc", email: "owner@maple.example", phone: "+14165550100" } }]);
    assert.deepEqual([done.account.mode, done.account.billingMode, done.account.status, done.rates, done.tracking], ["test", "merchant_wallet", "active", true, true]);
    assert.deepEqual(done.replaced, { rateProvider: "easypost", trackingProvider: null, rateCarrierIds: "ca_mine" });
    const [row] = await accounts();
    assert.deepEqual([row.externalAccountId, row.mode, row.markupBps], [children[0].id, "test", 500]);
    const { shipping } = await settings();
    assert.deepEqual([shipping.rateProvider, shipping.trackingProvider, shipping.rateCarrierIds], ["archway_shipping", "archway_shipping", undefined]);
    assert.equal(shipping.archwayManagedApiKey, children[0].test.key);
    assert.equal(shipping.easypostApiKey, "EZAKbyok", "the shop's own key stays");
    const sealed = await w.t.db.select().from(shopSecrets).where(eq(shopSecrets.orgId, w.shop.orgId));
    assert.deepEqual(sealed.map((s) => s.name).filter((n) => n.includes("archway")).sort(),
      ["shipping.archwayManagedApiKey", `shipping.archwayManagedApiKey:${children[0].id}:live`, `shipping.archwayManagedApiKey:${children[0].id}:test`]);
    await post("enable");
    assert.deepEqual([(await accounts()).length, children.length], [1, 1], "enabling again opens nothing");
    assert.deepEqual((await status()).account.status, "active");
  });

  test("a managed label is recorded at cost in the merchant wallet, and its void gives the same amounts back once", async () => {
    const { provider, label } = await buy();
    assert.deepEqual([provider, label.provider, label.costMinor], ["archway_shipping", "archway_shipping", "610"]);
    assert.equal(children[0].test.state.purchases, 1);
    const reference = label.providerLabelId;
    assert.deepEqual(await ledger(label.id), [["purchase", "merchant_wallet", 610n, 0n, 610n, "CAD", reference]]);
    await ok("POST", `/shipping-labels/${label.id}/void`, {});
    await ok("POST", `/shipping-labels/${label.id}/void`, {});
    assert.deepEqual(await ledger(label.id), [["purchase", "merchant_wallet", 610n, 0n, 610n, "CAD", reference], ["void_refund", "merchant_wallet", -610n, 0n, -610n, "CAD", reference]]);
  });

  test("an operator's platform_consolidated account records the markup, and a later change of terms does not change what a void gives back", async () => {
    const terms = (billingMode: "merchant_wallet" | "platform_consolidated", markupBps: number) => w.t.db.update(shippingAccounts).set({ billingMode, markupBps }).where(eq(shippingAccounts.orgId, w.shop.orgId));
    await terms("platform_consolidated", 500);
    const { label } = await buy();
    await terms("merchant_wallet", 0);
    await ok("POST", `/shipping-labels/${label.id}/void`, {});
    assert.deepEqual((await ledger(label.id)).map((e) => e.slice(0, 5)), [["purchase", "platform_consolidated", 610n, 31n, 641n], ["void_refund", "platform_consolidated", -610n, -31n, -641n]]);
  });

  test("the platform webhook: a bad signature is refused, an unknown account or mode is ignored, and a completed refund voids the label once", async () => {
    const { label } = await buy();
    const refund = { object: "Event", id: "evt_1", description: "refund.successful", mode: "test", user_id: children[0].id, result: { object: "Refund", id: "rfnd_1", shipment_id: label.providerLabelId, status: "refunded" } };
    assert.equal((await push(refund, { secret: "wrong" })).status, 401);
    assert.equal((await push(refund, { provider: "shipengine" })).status, 404);
    for (const event of [{ ...refund, user_id: "user_other" }, { ...refund, mode: "production" }, { ...refund, user_id: undefined }]) assert.deepEqual(await push(event), { status: 200, json: { ok: true, ignored: true, recorded: 0 } });
    assert.equal((await ledger(label.id)).length, 1);
    assert.deepEqual((await push(refund)).json, { ok: true, voided: true });
    assert.deepEqual((await push(refund)).json, { ok: true, voided: false });
    assert.deepEqual((await ledger(label.id)).map((e) => [e[0], e[4], e[6]]), [["purchase", 610n, label.providerLabelId], ["void_refund", -610n, "rfnd_1"]]);
    const secret = env.ARCHWAY_SHIPPING_WEBHOOK_SECRET;
    delete env.ARCHWAY_SHIPPING_WEBHOOK_SECRET;
    assert.equal((await push(refund)).status, 503);
    env.ARCHWAY_SHIPPING_WEBHOOK_SECRET = secret;
  });

  test("the platform webhook records tracking on the account's own shop only, once per scan", async () => {
    const other = await seedShop(w.t.db);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { fulfillment } = await ok("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: false, trackingNumber: "1Z999AA10123456784", trackingCompany: "UPS" }, 201);
    const event = { object: "Event", description: "tracker.updated", mode: "test", user_id: children[0].id, result: {
      object: "Tracker", id: "trk_1", carrier: "UPS", tracking_code: "1Z999AA10123456784", status: "in_transit",
      tracking_details: [{ object: "TrackingDetail", status: "in_transit", status_detail: "arrived_at_facility", datetime: new Date(Date.now() - 60_000).toISOString(), message: "Arrived" }],
    } };
    assert.deepEqual((await push(event)).json, { ok: true, recorded: 1 });
    assert.deepEqual((await push(event)).json, { ok: true, recorded: 0 });
    const { rows } = await w.t.pool.query("select org_id, fulfillment_id from base.cm__fulfillment_events where org_id in ($1, $2)", [w.shop.orgId, other.orgId]);
    assert.deepEqual(rows, [{ org_id: w.shop.orgId, fulfillment_id: fulfillment.id }]);
  });

  test("going live reuses the account with its live key, and a test label is still voided with the test key", async () => {
    const { label } = await buy();
    setLive(true);
    try {
      assert.equal((await post("enable")).account.mode, "live");
      assert.equal(children.length, 1, "no second account at the provider");
      assert.deepEqual((await accounts()).map((a) => [a.mode, a.status, a.externalAccountId]), [["test", "disconnected", children[0].id], ["live", "active", children[0].id]]);
      assert.equal((await settings()).shipping.archwayManagedApiKey, children[0].live.key);
      const voids = [children[0].test.state.voids, children[0].live.state.voids];
      await ok("POST", `/shipping-labels/${label.id}/void`, {});
      assert.deepEqual([children[0].test.state.voids, children[0].live.state.voids], [voids[0] + 1, voids[1]]);
      assert.equal((await ledger(label.id)).length, 2);
      const live = await buy();
      assert.equal(children[0].live.state.purchases, 1);
      delete process.env.ARCHWAY_ALLOW_LIVE_PAYMENTS;
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const refused = await admin("POST", `/orders/${order.number}/shipping-labels`, { rateId: "rate_x", shipmentId: "shp_x" });
      assert.deepEqual([refused.status, refused.json.userErrors?.[0]?.code], [409, "LIVE_POSTAGE_NOT_ALLOWED"]);
      await ok("POST", `/shipping-labels/${live.label.id}/void`, {});
    } finally { setLive(false); }
    assert.equal((await post("enable")).account.mode, "test");
    assert.deepEqual((await accounts()).map((a) => a.status), ["active", "disconnected"]);
  });

  test("disabling turns the provider off and keeps the labels: they void after BYOK is back, and a BYOK label is recorded as byok and voids after re-enabling", async () => {
    const { label } = await buy();
    const done = await post("disable");
    assert.deepEqual([done.account.status, done.rates, done.tracking], ["disconnected", false, false]);
    await post("disable");
    const { shipping } = await settings();
    assert.deepEqual([shipping.rateProvider, shipping.trackingProvider], ["none", "none"]);
    assert.equal((await admin("PATCH", "/settings", { shipping: { rateProvider: "archway_shipping" } })).status, 409);

    const byok = providers.account("easypost");
    await ok("POST", "/settings/secrets", { name: "shipping.easypostApiKey", value: byok.key });
    await ok("PATCH", "/settings", { shipping: { rateProvider: "easypost" } });
    await ok("POST", `/shipping-labels/${label.id}/void`, {});
    assert.equal(byok.state.voids, 0, "the managed label is never voided at the shop's own account");
    assert.equal((await ledger(label.id)).length, 2);

    const own = await buy();
    assert.equal(own.label.provider, "easypost");
    assert.deepEqual((await ledger(own.label.id)).map((e) => e.slice(0, 5)), [["purchase", "byok", 610n, 0n, 610n]]);
    await post("enable", { tracking: false });
    assert.deepEqual([(await settings()).shipping.trackingProvider, children.length], ["none", 1]);
    await ok("POST", `/shipping-labels/${own.label.id}/void`, {});
    assert.equal(byok.state.voids, 1);
  });

  test("a suspended account buys nothing, and disabling and enabling again does not lift the suspension", async () => {
    await w.t.db.update(shippingAccounts).set({ status: "suspended" }).where(and(eq(shippingAccounts.orgId, w.shop.orgId), eq(shippingAccounts.status, "active")));
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const refused = await admin("POST", `/orders/${order.number}/shipping-labels`, { rateId: "rate_x", shipmentId: "shp_x" });
    assert.deepEqual([refused.status, refused.json.userErrors?.[0]?.code], [409, "ARCHWAY_SHIPPING_NOT_ENABLED"]);
    assert.equal((await post("disable")).account.status, "suspended");
    await post("enable", {}, 409);
    assert.equal((await settings()).shipping.rateProvider, "none");
  });

  test("no key, the platform's or a child's, reaches a response, the governance ledger or a log line", async () => {
    const stored = JSON.stringify((await withOrg(w.shop.orgId, () => w.t.pool.query("select to_jsonb(r) as r from base.cm__gov_requests r where org_id = $1", [w.shop.orgId]))).rows);
    const seen = [stored, logs.join("\n"), JSON.stringify(await status()), JSON.stringify(await ok("GET", "/settings", undefined))].join("\n");
    for (const secret of [...secrets, WEBHOOK_SECRET]) assert.ok(!seen.includes(secret));
    assert.ok(!seen.includes(children[0].id), "nor the account's id at the provider");
  });
});
