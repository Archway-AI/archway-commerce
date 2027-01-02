// The read-only settings screens (Payments, Domains, Customer events) through the real admin routes. A shop is made through the platform route, as in
// persistence.test.ts, and configured with the settings routes the screens write through. No secret may appear in an answer.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { adminRoutes } from "../admin/routes.ts";
import { API_VERSION } from "../http/api-version.ts";
import { createShopApp } from "../server.ts";
import { events, govRequests, serverEventDeliveries, shopSettingsRows } from "../db/schema.ts";
import { platformShopRoutes } from "./platform.ts";
import { loadShopSettings } from "./settings.ts";
import { paymentsFromSettings } from "./payments.ts";
import { dnsRecordFor, readDomains } from "./domains-admin.ts";

let fixture: Awaited<ReturnType<typeof testDatabase>>;
let platform: ReturnType<typeof platformShopRoutes>;
let admin: ReturnType<typeof adminRoutes>;
const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
const oldSecretsKey = process.env.ARCHWAY_SECRETS_KEY;
const oldLive = process.env.ARCHWAY_ALLOW_LIVE_STRIPE;

before(async () => {
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  delete process.env.ARCHWAY_ALLOW_LIVE_STRIPE;
  fixture = await testDatabase("setreads");
  platform = platformShopRoutes(fixture.db, platformKey);
  admin = adminRoutes(fixture.db, {});
});
after(async () => {
  if (oldSecretsKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = oldSecretsKey;
  if (oldLive !== undefined) process.env.ARCHWAY_ALLOW_LIVE_STRIPE = oldLive;
  await fixture?.drop();
});

const send = (app: typeof admin, path: string, method: string, token: string, input?: unknown) =>
  app.request(path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: input === undefined ? undefined : JSON.stringify(input) });

async function createShop(currency = "USD") {
  const handle = "reads-" + randomUUID();
  const res = await send(platform, "/admin/v1/platform/shops", "POST", platformKey, { name: "Reads test", handle, currency });
  assert.equal(res.status, 201);
  const { orgId, staffKey, storefrontToken } = (await res.json()) as { orgId: string; staffKey: string; storefrontToken: string };
  const base = `/admin/v1/orgs/${orgId}`;
  return {
    orgId, handle, staffKey, storefrontToken,
    get: async (path: string) => { const r = await send(admin, base + path, "GET", staffKey); assert.equal(r.status, 200, await r.clone().text()); return { json: await r.json() as Record<string, any>, text: await r.text().catch(() => "") }; },
    patch: async (body: unknown) => assert.equal((await send(admin, base + "/settings", "PATCH", staffKey, body)).status, 200),
    secret: async (name: string, value: string) => assert.equal((await send(admin, base + "/settings/secrets", "POST", staffKey, { name, value })).status, 200),
    bindDomain: async (host: string, verified: boolean) => assert.equal((await send(platform, `/admin/v1/platform/shops/${orgId}/domains`, "POST", platformKey, { host, verified })).status, 200),
  };
}

test("Online Store preferences round-trip through governed settings and publish the shop's description", async () => {
  const shop = await createShop();
  const other = await createShop();
  const app = await createShopApp(fixture.db);
  const identity = async (token: string) => {
    const result = await app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token },
      body: JSON.stringify({ query: "{ shop { name description } }" }),
    });
    assert.equal(result.status, 200);
    const body = await result.json();
    assert.equal(body.errors, undefined);
    return body.data.shop;
  };
  const initial = { name: "Reads test", description: null };
  assert.deepEqual(await identity(shop.storefrontToken), initial);
  const values = { homePageTitle: "Field notes", metaDescription: "Equipment for the trail.", socialSharingImageUrl: "https://cdn.example.com/trail.jpg" };
  const write = await send(admin, `/admin/v1/orgs/${shop.orgId}/settings`, "PATCH", shop.staffKey, { onlineStore: values });
  assert.equal(write.status, 200);
  assert.ok(write.headers.get("x-governance-request"));
  assert.deepEqual((await shop.get("/settings-pages/sales-channels")).json.settings, {
    "onlineStore.homePageTitle": values.homePageTitle,
    "onlineStore.metaDescription": values.metaDescription,
    "onlineStore.socialSharingImageUrl": values.socialSharingImageUrl,
  });
  assert.deepEqual(await identity(shop.storefrontToken), { ...initial, description: values.metaDescription });
  assert.deepEqual(await identity(other.storefrontToken), initial);
  const refused = await send(admin, `/admin/v1/orgs/${shop.orgId}/settings`, "PATCH", shop.staffKey, {
    onlineStore: { socialSharingImageUrl: "invalid", metaDescription: "Discard this change" },
  });
  assert.equal(refused.status, 400);
  assert.deepEqual(await identity(shop.storefrontToken), { ...initial, description: values.metaDescription });
  await shop.patch({ onlineStore: { metaDescription: null } });
  assert.deepEqual(await identity(shop.storefrontToken), initial);
  assert.equal((await shop.get("/settings-pages/sales-channels")).json.settings["onlineStore.socialSharingImageUrl"], values.socialSharingImageUrl);
});

describe("Payments", () => {
  test("tipping round-trips through checkout settings and rejects malformed arrays atomically", async () => {
    const shop = await createShop();
    const checkout = async () => (await loadShopSettings(fixture.db, shop.orgId)).checkout;
    const defaults = await checkout();
    assert.equal(defaults.tippingEnabled, false);
    const patch = { tippingEnabled: true, tippingPresets: [500, 1250], tippingLabel: "Gratuity", tippingCustomEnabled: false, tippingMaxBps: 3000 };
    await shop.patch({ checkout: patch });
    const page = (await shop.get("/settings-pages/checkout")).json.settings;
    assert.equal(page["checkout.tippingPresets"], "500,1250");
    assert.equal(page["checkout.tippingEnabled"], "true");
    for (const tippingPresets of [[-1], [0.2], [100, 100], [5001], ["500"], {}]) {
      const result = await send(admin, `/admin/v1/orgs/${shop.orgId}/settings`, "PATCH", shop.staffKey, { checkout: { tippingEnabled: false, tippingPresets } });
      assert.equal(result.status, 400);
    }
    assert.deepEqual(await checkout(), { ...defaults, ...patch });
    await shop.patch({ checkout: Object.fromEntries(Object.keys(patch).map(name => [name, null])) });
    assert.deepEqual(await checkout(), defaults);
  });

  test("storefront express settings round-trip as text and clear back to defaults", async () => {
    const shop = await createShop();
    const checkout = async () => (await loadShopSettings(fixture.db, shop.orgId)).checkout;
    assert.equal((await checkout()).expressButtonsEnabled, true);
    await shop.patch({ checkout: { expressButtonsEnabled: false, expressWallets: ["paypal", "venmo"] } });
    const page = (await shop.get("/settings-pages/payment-provider")).json.settings;
    assert.equal(page["checkout.expressButtonsEnabled"], "false");
    assert.equal(page["checkout.expressWallets"], "paypal,venmo");
    assert.equal((await checkout()).expressButtonsEnabled, false);
    assert.deepEqual((await checkout()).expressWallets, ["paypal", "venmo"]);
    await shop.patch({ checkout: { expressButtonsEnabled: null, expressWallets: [] } });
    assert.equal((await checkout()).expressButtonsEnabled, true);
    assert.equal((await checkout()).expressWallets, undefined);
  });

  test("private and restricted keys cannot be submitted as a Stripe publishable key", async () => {
    const shop = await createShop();
    for (const prefix of ["sk_", "rk_", "unknown_"]) {
      const value = prefix + randomUUID();
      const response = await send(admin, `/admin/v1/orgs/${shop.orgId}/settings`, "PATCH", shop.staffKey, { stripe: { publishableKey: value } });
      assert.equal(response.status, 400);
      assert.equal((await response.text()).includes(value), false);
      assert.equal(response.headers.has("x-governance-request"), false);
    }
    await shop.patch({ stripe: { publishableKey: "pk_test_public" } });
    assert.equal((await shop.get("/settings-pages/payment-provider")).json.settings["stripe.publishableKey"], "pk_test_public");
    await shop.patch({ stripe: { publishableKey: null } });
    assert.equal((await shop.get("/settings-pages/payment-provider")).json.settings["stripe.publishableKey"], null);
  });

  test("settlement currency accepts three letters or a clear", async () => {
    const shop = await createShop();
    await shop.patch({ stripe: { settlementCurrency: "eur" } });
    for (const value of ["US", "DOLLAR", "U2D"]) {
      const response = await send(admin, `/admin/v1/orgs/${shop.orgId}/settings`, "PATCH", shop.staffKey, { stripe: { settlementCurrency: value } });
      assert.equal(response.status, 400);
    }
    assert.equal((await shop.get("/settings-pages/payment-provider")).json.settings["stripe.settlementCurrency"], "eur");
    await shop.patch({ stripe: { settlementCurrency: null } });
    assert.equal((await shop.get("/settings-pages/payment-provider")).json.settings["stripe.settlementCurrency"], null);
  });

  test("payment method configuration accepts a pmc_ id or a clear, and a stored value of another shape is not used", async () => {
    const shop = await createShop();
    await shop.patch({ stripe: { paymentMethodConfiguration: "pmc_1QaBcDeFgHiJkLmN" } });
    for (const value of ["pm_123", "pmc_", "pmc_12 34", "PMC_123", "pmc_123\n"]) {
      const response = await send(admin, `/admin/v1/orgs/${shop.orgId}/settings`, "PATCH", shop.staffKey, { stripe: { paymentMethodConfiguration: value } });
      assert.equal(response.status, 400, JSON.stringify(value));
    }
    const page = (await shop.get("/settings-pages/payment-provider")).json;
    assert.equal(page.settings["stripe.paymentMethodConfiguration"], "pmc_1QaBcDeFgHiJkLmN");
    assert.equal((await loadShopSettings(fixture.db, shop.orgId)).stripe.paymentMethodConfiguration, "pmc_1QaBcDeFgHiJkLmN");
    // A value that got into the row some other way is shown, so it can be corrected, but checkout never sends it to Stripe.
    await fixture.db.update(shopSettingsRows).set({ settings: { "stripe.paymentMethodConfiguration": "not-a-config" } }).where(eq(shopSettingsRows.orgId, shop.orgId));
    assert.equal((await loadShopSettings(fixture.db, shop.orgId)).stripe.paymentMethodConfiguration, undefined);
    await shop.patch({ stripe: { paymentMethodConfiguration: null } });
    assert.equal((await shop.get("/settings-pages/payment-provider")).json.settings["stripe.paymentMethodConfiguration"], null);
  });

  test("a previously saved private key in the public field stays out of settings, approvals and checkout", async () => {
    const shop = await createShop();
    const response = await send(admin, `/admin/v1/orgs/${shop.orgId}/settings`, "PATCH", shop.staffKey, { stripe: { publishableKey: "pk_test_public" } });
    assert.equal(response.status, 200);
    const requestId = response.headers.get("x-governance-request")!;
    const legacy = "sk_" + randomUUID();
    await fixture.db.update(shopSettingsRows).set({ settings: { "stripe.publishableKey": legacy } }).where(eq(shopSettingsRows.orgId, shop.orgId));
    await fixture.db.update(govRequests).set({ params: { settings: { stripe: { publishableKey: legacy } } } }).where(eq(govRequests.id, requestId));
    for (const path of ["/settings", "/settings-pages/payment-provider", `/approvals/${requestId}`]) {
      assert.equal(JSON.stringify((await shop.get(path)).json).includes(legacy), false, path);
    }
    const payments = paymentsFromSettings(await loadShopSettings(fixture.db, shop.orgId));
    assert.equal(payments.publishableKey === undefined, true);
  });

  test("a shop with no Stripe key is not connected and captures automatically", async () => {
    const shop = await createShop("CAD");
    const { json } = await shop.get("/payments");
    assert.equal(json.provider.connected, false);
    assert.equal(json.provider.mode, null);
    assert.equal(json.provider.usable, false);
    assert.deepEqual(json.capture, { method: "automatic", options: ["automatic", "manual", "manual_on_fulfill"], detail: json.capture.detail });
    assert.equal(json.methods.find((m: { id: string }) => m.id === "stripe").enabled, false);
    assert.equal(json.methods.find((m: { id: string }) => m.id === "gift_cards").enabled, true);
  });

  test("a test key shows test mode and the methods it turns on; the provider's keys, payout currency and checkout page are not in the answer", async () => {
    const shop = await createShop();
    const secretKey = "sk_test_" + randomBytes(12).toString("hex");
    const webhookSecret = "whsec_" + randomBytes(12).toString("hex");
    await shop.secret("stripe.secretKey", secretKey);
    await shop.secret("stripe.webhookSecret", webhookSecret);
    await shop.patch({ stripe: { publishableKey: "pk_test_abcdefgh1234", settlementCurrency: "eur" }, checkout: { ui: "hosted", applePayDomainAssociation: "file-body" } });
    const body = await (await send(admin, `/admin/v1/orgs/${shop.orgId}/payments`, "GET", shop.staffKey)).text();
    for (const plumbing of [secretKey, webhookSecret, "sk_test", "whsec_", "pk_test", "1234", "EUR", "hosted", "file-body"]) assert.ok(!body.includes(plumbing), plumbing);
    const json = JSON.parse(body);
    assert.deepEqual(json.provider, { name: "Stripe", connected: true, mode: "test", livePaymentsAllowed: false, usable: true, problems: [] });
    assert.equal(json.methods.find((m: { id: string }) => m.id === "apple_pay").enabled, true);
    assert.deepEqual(Object.keys(json).sort(), ["capture", "experimentalAdaptersEnabled", "methods", "provider", "shopCountry"]);
    assert.equal(json.experimentalAdaptersEnabled, false);
    assert.equal(json.shopCountry, "US");
  });

  test("the wallets and local payment methods are listed as Stripe readiness, and a payment method configuration is never shown by its id", async () => {
    const shop = await createShop();
    const methods = async () => (await shop.get("/payments")).json.methods as { id: string; name: string; enabled: boolean; detail: string }[];
    const ids = ["stripe", "apple_pay", "google_pay", "link", "local_methods", "gift_cards", "manual"];
    assert.deepEqual((await methods()).map((m) => m.id), ids);
    assert.deepEqual((await methods()).filter((m) => ["google_pay", "link", "local_methods"].includes(m.id)).map((m) => m.enabled), [false, false, false], "nothing through Stripe before it is connected");
    await shop.secret("stripe.secretKey", "sk_test_" + randomBytes(12).toString("hex"));
    const connected = await methods();
    assert.deepEqual(connected.filter((m) => ["google_pay", "link", "local_methods"].includes(m.id)).map((m) => [m.name, m.enabled]), [["Google Pay", true], ["Link", true], ["Local payment methods", true]]);
    assert.match(connected.find((m) => m.id === "local_methods")!.detail, /Klarna, iDEAL, SEPA Direct Debit, Bancontact, Pix, PayPal/);
    assert.equal(connected.find((m) => m.id === "apple_pay")!.enabled, false, "Apple Pay still needs its domain file");
    await shop.patch({ stripe: { paymentMethodConfiguration: "pmc_1QaBcDeFgHiJkLmN" } });
    const body = await (await send(admin, `/admin/v1/orgs/${shop.orgId}/payments`, "GET", shop.staffKey)).text();
    assert.ok(!body.includes("pmc_"), "the configuration's id is plumbing, kept on the payment provider page");
    assert.match(body, /your chosen Stripe payment method configuration/);
  });

  test("a live key is live mode, and not usable where the deployment has not allowed live payments", async () => {
    const shop = await createShop();
    await shop.secret("stripe.secretKey", "sk_live_" + randomBytes(12).toString("hex"));
    const { json } = await shop.get("/payments");
    assert.equal(json.provider.mode, "live");
    assert.equal(json.provider.usable, false);
  });

  test("another shop's connection is not visible", async () => {
    const a = await createShop(), b = await createShop();
    await a.secret("stripe.secretKey", "sk_test_" + randomBytes(12).toString("hex"));
    assert.equal((await b.get("/payments")).json.provider.connected, false);
    assert.equal((await send(admin, `/admin/v1/orgs/${b.orgId}/payments`, "GET", a.staffKey)).status, 401, "a key of one shop does not read another's");
  });

});

describe("Domains", () => {
  test("the storefront host is the primary domain; a bound domain shows connected, an unbound one the record to create", async () => {
    const shop = await createShop();
    // The shop's permanent domain (GR-21) is set at creation; a later urls.shopDomain does not rename it.
    const shopDomain = `${shop.handle}.myshopify.com`;
    await shop.patch({ urls: { storefrontUrl: "https://shop.example.org", publicUrl: "https://api.example.net", shopDomain: "Reads.myshopify.com" } });
    await shop.bindDomain("www.example.org", true);
    await shop.bindDomain("old.example.org", false);
    const { json } = await shop.get("/domains");
    assert.deepEqual((await shop.get("/domains?view=summary")).json, {
      primary: "shop.example.org", shopDomain,
    });
    assert.equal(json.primary, "shop.example.org");
    assert.equal(json.shopDomain, shopDomain);
    assert.equal(json.apiHost, "api.example.net");
    assert.deepEqual(json.domains.map((d: { host: string; primary: boolean; status: string }) => [d.host, d.primary, d.status]), [
      ["shop.example.org", true, "awaiting_verification"], ["old.example.org", false, "awaiting_verification"], ["www.example.org", false, "connected"],
    ]);
    assert.deepEqual(json.domains[0].records, [{ type: "CNAME", name: "shop.example.org", value: "api.example.net" }]);
    assert.deepEqual(json.domains[2].records, [], "a connected domain needs no record");
  });

  test("without a public URL the record has no target, and a bare domain gets an ALIAS", async () => {
    const shop = await createShop();
    await shop.bindDomain("bare-" + randomUUID().slice(0, 8) + ".org", false);
    const { json } = await shop.get("/domains");
    assert.equal(json.apiHost, null);
    assert.equal(json.domains[0].records[0].type, "ALIAS");
    assert.equal(json.domains[0].records[0].value, null);
    assert.deepEqual(dnsRecordFor("a.b.example.com", "x.test"), { type: "CNAME", name: "a.b.example.com", value: "x.test" });
    assert.equal(dnsRecordFor("shop.co.uk", "x.test").type, "ALIAS", "shop.co.uk is a bare domain under co.uk");
    assert.equal(dnsRecordFor("www.shop.co.uk", "x.test").type, "CNAME");
  });

  test("a shop sees its own domains only", async () => {
    const a = await createShop(), b = await createShop();
    const host = `only-${randomUUID().slice(0, 8)}.example.org`;
    await a.bindDomain(host, true);
    assert.deepEqual((await b.get("/domains")).json.domains, []);
    assert.deepEqual((await readDomains(fixture.db, a.orgId)).domains.map((d) => d.host), [host]);
  });
});

describe("Customer events", () => {
  test("the Archway pixel is listed with its consent rule and the browser events of the last 7 days; custom pixels are their own routes", async () => {
    const shop = await createShop();
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 24 * 3_600_000);
    await fixture.db.insert(events).values([
      { orgId: shop.orgId, id: randomUUIDv7(), eventId: "e1", name: "page_viewed", source: "browser", occurredAt: at(1), context: {}, data: {} },
      { orgId: shop.orgId, id: randomUUIDv7(), eventId: "e2", name: "page_viewed", source: "browser", occurredAt: at(2), context: {}, data: {} },
      { orgId: shop.orgId, id: randomUUIDv7(), eventId: "e3", name: "product_viewed", source: "browser", occurredAt: at(0.5), context: {}, data: {} },
      { orgId: shop.orgId, id: randomUUIDv7(), eventId: "e4", name: "page_viewed", source: "browser", occurredAt: at(20), context: {}, data: {} },
      { orgId: shop.orgId, id: randomUUIDv7(), eventId: "e5", name: "purchase", source: "server", occurredAt: at(1), context: {}, data: {} },
    ]);
    const { json } = await shop.get("/customer-events");
    const pixel = json.pixels[0];
    assert.equal(pixel.id, "archway-pixel");
    assert.equal(pixel.status, "connected");
    assert.equal(pixel.privacy.analytics, true);
    assert.equal(pixel.events7d, 3, "an older event and a server event are not counted");
    assert.deepEqual(json.events, [{ name: "page_viewed", count: 2 }, { name: "product_viewed", count: 1 }]);
    assert.equal(json.customPixels.supported, true);
    assert.deepEqual(json.pixels.map((p: { id: string }) => p.id), ["archway-pixel"], "the server-side destinations are Archway Commerce's, not this page's");
  });

  test("Server-side events: a configured destination shows its id and sends there, and never its secret", async () => {
    const shop = await createShop();
    await shop.patch({ serverEvents: { ga4MeasurementId: "G-TEST1234" } });
    const apiSecret = "ga4secret" + randomBytes(8).toString("hex");
    await shop.secret("serverEvents.ga4ApiSecret", apiSecret);
    await fixture.db.insert(serverEventDeliveries).values([
      { orgId: shop.orgId, outboxId: randomUUIDv7(), provider: "ga4", eventId: "a", status: "sent" },
      { orgId: shop.orgId, outboxId: randomUUIDv7(), provider: "ga4", eventId: "b", status: "sent" },
      { orgId: shop.orgId, outboxId: randomUUIDv7(), provider: "ga4", eventId: "c", status: "failed" },
    ]);
    assert.ok(!JSON.stringify((await shop.get("/customer-events")).json).includes("G-TEST1234"));
    const body = await (await send(admin, `/admin/v1/orgs/${shop.orgId}/settings-pages/server-events`, "GET", shop.staffKey)).text();
    assert.ok(!body.includes(apiSecret));
    const page = JSON.parse(body);
    assert.equal(page.settings["serverEvents.ga4MeasurementId"], "G-TEST1234");
    assert.equal(page.secrets["serverEvents.ga4ApiSecret"], true);
    const ga4 = page.status.destinations.find((d: { id: string }) => d.id === "ga4");
    assert.deepEqual([ga4.status, ga4.sent7d, ga4.failed7d], ["connected", 2, 1]);
  });
});
