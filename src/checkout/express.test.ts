import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { installFunctionInput } from "../functions/admin-input.ts";
import { shutdownFunctionHost } from "../functions/host.ts";
import { createPaymentCustomization } from "../functions/payment-customizations.ts";
import { installFunction } from "../functions/store.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import { adminRoutes } from "../admin/routes.ts";
import { createKey } from "../governance/keys.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { captureAuthorizedOrder, voidAuthorizedOrder } from "../orders/capture.ts";
import { cartGid, writeCart } from "../cart/cart.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { orders, paymentAccounts, carts, checkouts, customerAccountClients, customers, inventoryLevels, landedCostOperations, shops, shopSettingsRows, storeCreditEntries, storeCreditHolds, taxOperations } from "../db/schema.ts";
import { issueTokens } from "../customer/store.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { withLandedCostPort } from "../landed-cost/provider.ts";
import { zonosCart } from "../landed-cost/test-support.ts";
import { createMarket } from "../markets/admin.ts";
import { registerMerchantAccount, registerPaymentAccount, registerTaxAccount } from "../payments/accounts.ts";
import { adyenPrimaryShop } from "../payments/adyen-test-support.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { Hono } from "hono";
import { registerPayPalWebhooks } from "../webhooks/paypal.ts";
import { disputes } from "../db/schema.ts";
import { FakePayPal, fakePayPalSignature } from "../payments/fake-paypal.ts";
import { createPayPalGateway } from "../payments/paypal-adapter.ts";
import { PayPalClient } from "../payments/paypal-client.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { createShopApp } from "../server.ts";
import { paymentGatewayRegistry } from "../shop/payments.ts";
import { anrokTaxProvider } from "../tax/anrok-adapter.ts";
import { avalaraTaxProvider } from "../tax/avalara-adapter.ts";
import { FakeAnrok } from "../tax/fake-anrok.ts";
import { FakeAvalara } from "../tax/fake-avalara.ts";
import { stripeTaxProvider } from "../tax/port.ts";
import { StubTaxRegistrations } from "../tax/registrations.ts";
import { notConfigured } from "../tax/status.ts";
import { setup } from "./manual-capture-test-support.ts";
import { fakeDeps, FakeStripe, levelOf, newCart, seedShop, testApp as unboundApp, testDatabase, usedCount } from "./test-support.ts";
import { eq } from "drizzle-orm";

function testApp(...args: Parameters<typeof unboundApp>) {
  const app = unboundApp(...args);
  const orgId = args[1].paymentsShop;
  if (!orgId) throw new Error("Missing express test shop");
  return { request: (...input: Parameters<typeof app.request>) => withOrg(orgId, () => app.request(...input)) };
}

let t: Awaited<ReturnType<typeof testDatabase>>;
before(async () => { t = await testDatabase("express"); });
after(async () => { await t?.drop(); });

const origin = "http://store.test";
const address = { countryCode: "CA", provinceCode: "ON", city: "Toronto", postalCode: "M5V 1A1" };
async function fixture() {
  const shop = await seedShop(t.db);
  const stripe = new FakeStripe();
  const deps = fakeDeps(stripe, { paymentsShop: shop.orgId });
  const app = testApp(t.db, deps);
  const request = (path: string, init?: RequestInit, remoteAddress = "192.0.2.1") =>
    app.request("http://archway.test/checkout/express/" + path, init, { incoming: { socket: { remoteAddress } } });
  const post = async (path: string, body: object, status = 200) => {
    const response = await request(path, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const item = { variantId: shop.A.gid, quantity: 1, shippingAddress: address };
  return { shop, stripe, request, post, item };
}

test("only the storefront gets CORS and explicit public Stripe fields", async () => {
  const { request } = await fixture();
  for (const bad of ["null", "http://store.test.other", "http://archway.test"]) {
    const response = await request("config", { headers: { origin: bad } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.has("Access-Control-Allow-Origin"), false);
  }
  assert.equal((await request("quote", { method: "POST" })).status, 403);
  const preflight = await request("quote", { method: "OPTIONS", headers: { origin } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal(preflight.headers.get("Access-Control-Max-Age"), "600");
  const config = await request("config", { headers: { origin } });
  assert.equal(config.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await config.json(), { enabled: true, provider: "stripe", wallets: ["apple_pay", "google_pay", "link"],
    captureMethod: "automatic", currency: "CAD", countryCode: "CA", supportedCountries: ["CA"], publishableKey: "pk_test_fake_publishable_key" });
});

function assertThrottled(response: Response, windowSeconds: number) {
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal(response.headers.get("Vary"), "Origin");
  const wait = Number(response.headers.get("Retry-After"));
  assert.ok(wait > 0 && wait <= windowSeconds);
}

for (const [action, max] of [["quote", 60], ["session", 20]] as const) {
  test(`${action} limits each client independently before processing the cart`, async () => {
    const { request, item } = await fixture();
    const send = (ip: string) => request(action, { method: "POST",
      headers: { origin, "content-type": "application/json", "x-real-ip": ip },
      body: JSON.stringify({ ...item, quantity: 0 }) }, ip);
    for (let i = 0; i < max; i++) assert.equal((await send("192.0.2.1")).status, 409);
    assertThrottled(await send("192.0.2.1"), 60);
    assert.equal((await send("192.0.2.2")).status, 409);
  });
}

test("invalid quote codes consume the five-minute discount budget shared with sessions", async () => {
  const { request, item, post } = await fixture();
  const send = (action: string, discountCode: string) => request(action, { method: "POST",
    headers: { origin, "content-type": "application/json", "x-real-ip": "192.0.2.1" },
    body: JSON.stringify({ ...item, discountCode }) });
  for (let i = 0; i < 30; i++) assert.equal((await send("quote", "INVALID" + i)).status, 409);
  for (const action of ["quote", "session"]) assertThrottled(await send(action, "FIVEOFF"), 300);
  await post("quote", item);
});

async function customizeWallets(orgId: string, operations: object[]) {
  const scopes = ["write_payment_customizations"];
  await withTx(t.db, async tx => {
    const app = await createApp(tx, orgId, { kind: "custom", title: "Wallet settings", scopes }, "tester");
    const { installation } = await installApp(tx, orgId, app.id, scopes, { display: "tester", keyId: null }, { merge: false });
    const fn = await installFunction(tx, orgId, installFunctionInput({
      appId: app.id, handle: "wallet-config", title: "Wallet config", target: "cart.payment-methods.transform.run",
      inputQuery: "query { paymentMethods { id placements } }",
      wasmBase64: Buffer.from(staticOutputWasm(JSON.stringify({ operations }))).toString("base64"),
    }));
    await createPaymentCustomization(tx, orgId, { appId: app.id, installationId: installation.id }, {
      functionId: fn.id, functionHandle: fn.handle, functionVersion: fn.version, title: "Disable Apple Pay", enabled: true,
    });
  }, { orgId });
}

test("customized express checkout refuses a hidden wallet before reserving stock or contacting a provider", async context => {
  context.after(shutdownFunctionHost);
  const { shop, post, stripe, item } = await fixture();
  const { orgId } = shop;
  await customizeWallets(orgId, [{ paymentMethodHide: {
    paymentMethodId: "gid://shopify/PaymentCustomizationPaymentMethod/apple_pay", placements: ["ACCELERATED_CHECKOUT"],
  } }]);
  for (const path of ["quote", "session"]) {
    const refused = await post(path, { ...item, wallet: "apple_pay" }, 409);
    assert.equal(refused.error.code, "WALLET_UNAVAILABLE");
    assert.equal((await levelOf(t.db, orgId, shop.A.id)).reserved, 0);
    assert.equal((await t.db.select().from(checkouts).where(eq(checkouts.orgId, orgId))).length, 0);
    assert.equal(stripe.sessions.size, 0);
  }
  const allowed = await post("session", { ...item, wallet: "google_pay" });
  assert.equal(allowed.provider, "stripe");
  assert.equal((await levelOf(t.db, orgId, shop.A.id)).reserved, 1);
});

test("PDP quote rolls back discounts, inventory and cart then session freezes the same price", async () => {
  const { shop, post, item } = await fixture();
  const input = { ...item, discountCode: "FIVEOFF" };
  const quote = await post("quote", input);
  assert.equal(quote.totalMinor, "2000");
  assert.equal(quote.discountMinor, "500");
  assert.equal(quote.shippingOptions[0].amountMinor, "500");
  assert.equal(quote.selectedShippingOptionId, quote.shippingOptions[0].id);
  assert.equal((await t.db.select().from(carts).where(eq(carts.orgId, shop.orgId))).length, 0);
  assert.equal(await usedCount(t.db, shop.orgId, "FIVEOFF"), 0);
  const result = await post("session", { ...input, shippingRateId: quote.selectedShippingOptionId, wallet: "apple_pay" });
  assert.deepEqual(result.totals, quote);
  assert.equal(result.provider, "stripe");
  assert.ok(result.clientSecret);
  assert.match(result.checkoutUrl, /^http:\/\/store.test\/checkouts\/cn\//);
  const [row] = await t.db.select().from(checkouts).where(eq(checkouts.orgId, shop.orgId));
  assert.equal(result.checkoutHandle, row.checkoutHandle);
  assert.equal(result.checkoutId, row.id);
  assert.equal(result.revision, String(row.version));
  assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 1);
  assert.equal(await usedCount(t.db, shop.orgId, "FIVEOFF"), 1);
});

test("cart quotes require proof, leave buyer details untouched and allow refreshing an open session", async () => {
  const { shop, post } = await fixture();
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 2 }], ["SAVE10"]);
  const input = { cartToken: cartGid(cart), shippingAddress: address };
  assert.equal((await post("quote", { ...input, cartToken: cart.token }, 409)).error.code, "INVALID_CART");
  assert.equal((await post("quote", input)).totalMinor, "2300");
  const [row] = await t.db.select().from(carts).where(eq(carts.id, cart.id));
  assert.equal(row.deliveryAddress, null);
  const first = await post("session", input);
  assert.deepEqual(await post("quote", input), first.totals);
  const [open] = await t.db.select().from(checkouts).where(eq(checkouts.id, first.checkoutId));
  assert.equal(open.status, "open");
  const second = await post("session", input);
  assert.notEqual(first.checkoutId, second.checkoutId);
  assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).reserved, 2);
});

test("invalid quantity, stock, shipping options and unsupported wallets fail before payment", async () => {
  const { post, item } = await fixture();
  assert.equal((await post("quote", { ...item, quantity: 1.5 }, 409)).error.code, "INVALID_CART");
  assert.equal((await post("quote", { ...item, quantity: 2 }, 409)).error.code, "OUT_OF_STOCK");
  assert.equal((await post("quote", { ...item, shippingAddress: { countryCode: "GB" } }, 422)).error.code, "UNSHIPPABLE_ADDRESS");
  assert.equal((await post("quote", { ...item, shippingRateId: "missing" }, 422)).error.code, "UNSHIPPABLE_ADDRESS");
  assert.equal((await post("session", { ...item, wallet: "paypal" }, 409)).error.code, "WALLET_UNAVAILABLE");
});

test("wallet settings filter both endpoints and disable sessions", async () => {
  const { shop, request, post, item } = await fixture();
  await t.db.insert(shopSettingsRows).values({ orgId: shop.orgId, settings: { "checkout.expressWallets": "link" } });
  const config = await request("config", { headers: { origin } });
  assert.deepEqual((await config.json()).wallets, ["link"]);
  await post("session", { ...item, wallet: "google_pay" }, 409);
  await t.db.update(shopSettingsRows).set({ settings: { "checkout.expressButtonsEnabled": "false" } }).where(eq(shopSettingsRows.orgId, shop.orgId));
  await post("quote", item, 409);
  await post("session", item, 409);
});

test("Stripe Tax receives the partial wallet address and respects tax-inclusive prices", async () => {
  const { shop, stripe, post, item } = await fixture();
  stripe.taxAmount = 200;
  for (const pricesIncludeTax of [false, true]) {
    await t.db.update(shops).set({ taxMode: "stripe_tax", pricesIncludeTax }).where(eq(shops.orgId, shop.orgId));
    const quote = await post("quote", item);
    assert.equal(quote.taxesIncluded, pricesIncludeTax);
    assert.equal(quote.taxMinor, "200");
    assert.equal(quote.totalMinor, pricesIncludeTax ? "2500" : "2700");
    assert.equal(stripe.taxCalls.at(-1)?.customer_details?.address?.postal_code, address.postalCode);
    const session = await post("session", { ...item, variantId: shop.B.gid, quantity: 2 });
    assert.deepEqual(session.totals, quote);
  }
});

test("a Stripe Tax account prices previews without recording a checkout tax operation", async () => {
  const { shop, stripe, item } = await fixture();
  const { orgId } = shop;
  const account = await withOrg(orgId, () => registerTaxAccount(t.db, orgId, { taxProvider: "stripe_tax", accountRef: "acct_test" }));
  await t.db.update(shops).set({ taxProvider: "stripe_tax", taxAccountId: account.id }).where(eq(shops.orgId, orgId));
  stripe.taxAmount = 200;
  const tax = stripeTaxProvider(stripe, notConfigured, new StubTaxRegistrations());
  const app = testApp(t.db, fakeDeps(stripe, { paymentsShop: orgId, tax }));
  const response = await app.request("/checkout/express/quote", { method: "POST",
    headers: { origin, "content-type": "application/json" }, body: JSON.stringify(item) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).taxMinor, "200");
  assert.deepEqual(await t.db.select().from(taxOperations).where(eq(taxOperations.orgId, orgId)), []);
});

test("manual capture excludes Link and rejects an incompatible wallet before reserving stock", async ctx => {
  const { db, orgId, deps, shop } = await setup(ctx);
  const app = testApp(db, { ...deps, paymentsShop: orgId });
  const headers = { origin, "content-type": "application/json" };
  const config = await (await app.request("http://archway.test/checkout/express/config", { headers })).json();
  assert.equal(config.captureMethod, "manual");
  assert.deepEqual(config.wallets, ["apple_pay", "google_pay"]);
  const send = (wallet: string) => app.request("http://archway.test/checkout/express/session", {
    method: "POST", headers, body: JSON.stringify({ wallet, variantId: shop.A.id, quantity: 1, shippingAddress: address }),
  });
  assert.equal((await send("link")).status, 409);
  assert.equal((await send("apple_pay")).status, 200);
  const [row] = await db.select().from(checkouts).where(eq(checkouts.orgId, orgId));
  assert.equal(row.captureMethod, "manual");
});

test("Adyen returns only public config and an inline session that resumes by handle under RLS", async ctx => {
  const w = await adyenPrimaryShop(ctx);
  const app = testApp(w.db, { ...w.deps, paymentsShop: w.orgId });
  await withOrg(w.orgId, async () => {
    const headers = { origin, "content-type": "application/json" };
    const config = await (await app.request("/checkout/express/config", { headers })).json();
    assert.deepEqual(config, { provider: "adyen", enabled: true, captureMethod: "automatic", currency: "CAD", countryCode: "CA",
      supportedCountries: ["CA"], wallets: ["apple_pay", "google_pay", "paypal"], environment: "test", clientKey: w.config.clientKey });
    const response = await app.request("/checkout/express/session", { method: "POST", headers,
      body: JSON.stringify({ cartToken: cartGid(w.cart), wallet: "paypal" }) });
    assert.equal(response.status, 200);
    const session = await response.json();
    assert.ok(session.sessionData);
    assert.equal(session.provider, "adyen");
    assert.equal(new URL(session.checkoutUrl).search, "?h=" + session.checkoutHandle);
    assert.equal((await app.request(session.checkoutUrl)).status, 200);
  });
});

test("Adyen checkout and express config share the merchant wallet allow-list", async ctx => {
  const w = await adyenPrimaryShop(ctx);
  await w.admin.db.insert(shopSettingsRows).values({ orgId: w.orgId, settings: { "checkout.expressWallets": "apple_pay" } });
  const app = testApp(w.db, { ...w.deps, paymentsShop: w.orgId });
  const config = await withOrg(w.orgId, async () => (await app.request("/checkout/express/config", { headers: { origin } })).json());
  assert.deepEqual(config.wallets, ["apple_pay"]);
  const start = await w.page();
  const row = await w.checkoutRow();
  for (const response of [start, await w.returnPage(`h=${row.checkoutHandle}`)]) {
    assert.equal(response.status, 200);
    const html = await response.text();
    const csp = response.headers.get("content-security-policy") ?? "";
    assert.match(csp, /applepay.cdn-apple.com/);
    assert.doesNotMatch(csp, /pay.google.com|paypal/);
    assert.match(html, /data-csp-nonce=/);
    assert.equal(/data-express-wallets="([^"]*)"/.exec(html)?.[1], "apple_pay");
  }
});

test("manual Adyen capture disables all express wallets", async ctx => {
  const w = await adyenPrimaryShop(ctx);
  await w.admin.db.update(shops).set({ captureMethod: "manual" }).where(eq(shops.orgId, w.orgId));
  const app = testApp(w.db, { ...w.deps, paymentsShop: w.orgId });
  await withOrg(w.orgId, async () => {
    const headers = { origin, "content-type": "application/json" };
    const config = await (await app.request("/checkout/express/config", { headers })).json();
    assert.equal(config.captureMethod, "manual");
    assert.equal(config.enabled, false);
    assert.deepEqual(config.wallets, []);
    const response = await app.request("/checkout/express/session", { method: "POST", headers,
      body: JSON.stringify({ cartToken: cartGid(w.cart), wallet: "apple_pay" }) });
    assert.equal(response.status, 409);
    assert.equal(await w.checkoutRow(), undefined);
  });
});

for (const operation of ["manual", "automatic", "void"] as const) test(`PayPal ${operation} reuses the frozen express order and confirms once`, async () => {
  const captureMethod = operation === "void" ? "manual" : operation;
  const { db } = t;
  const { orgId } = await seedShop(db);
  const merchantId = operation === "void" ? "MERCHANT12347" : captureMethod === "manual" ? "MERCHANT12345" : "MERCHANT12346";
  const [account] = await db.insert(paymentAccounts).values({ orgId, id: randomUUIDv7(), paymentProvider: "paypal",
    merchantRef: merchantId, authMode: "oauth_partner", live: false, accepting: true, chargesEnabled: true }).returning();
  const child = await withOrg(orgId, () => registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: merchantId, currency: "CAD" }));
  await db.update(shops).set({ defaultPaymentProvider: "paypal", defaultPaymentAccountId: account.id, captureMethod }).where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "paypal" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakePayPal();
  const clientId = "platform";
  const gateway = createPayPalGateway(route, new PayPalClient({ clientId, merchantId, bnCode: "BN", clientSecret: "test-only", fetch: fake.fetch }));
  const deps = fakeDeps(new FakeStripe(), { paymentsShop: orgId, paypalPrimary: true, paypal: { accountId: account.id, clientId, live: false },
    registry: id => paymentGatewayRegistry(id, [gateway]) });
  const app = testApp(db, deps);
  const headers = { origin, "content-type": "application/json" };
  const config = await (await app.request("/checkout/express/config", { headers })).json();
  assert.deepEqual(config.wallets, ["paypal"]);
  assert.equal(config.intent, captureMethod === "manual" ? "authorize" : "capture");
  const input = { variantId: "12", quantity: 2, shippingAddress: { ...address, address1: "1 Main St" }, wallet: "paypal", email: "buyer@example.com" };
  const post = (path: string, body: object, from = origin) => app.request(path, { method: "POST", headers: { ...headers, origin: from }, body: JSON.stringify(body) });
  const quote = await (await post("/checkout/express/quote", input)).json();
  assert.equal(fake.orders.size, 0);
  const response = await post("/checkout/express/session", input);
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.deepEqual(session.totals, quote);
  assert.equal(session.provider, "paypal");
  const { sessionId, revision } = session;
  const url = new URL(session.checkoutUrl);
  const page = await app.request(url.href);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /data-payment-provider="paypal"/);
  assert.equal(fake.orders.size, 1);
  assert.equal(fake.orders.get(sessionId)?.intent, config.intent.toUpperCase());
  const proof = { key: url.searchParams.get("key"), sessionId, revision };
  const grant = await (await post(url.pathname + "/grant", proof, url.origin)).json();
  assert.equal(grant.clientId, clientId);
  assert.equal(grant.intent, config.intent);
  assert.ok(!("clientSecret" in grant));
  const confirm = (orderID: string) => post(url.pathname + "/confirm", { ...proof, email: input.email, orderID }, url.origin);
  assert.equal((await confirm("another-order")).status, 400);
  fake.approve(sessionId);
  assert.equal((await confirm(sessionId)).status, 200);
  assert.ok((await confirm(sessionId)).status >= 400);
  const [checkout] = await db.select().from(checkouts).where(eq(checkouts.id, session.checkoutId));
  assert.ok(checkout.providerPaymentId);
  assert.equal(checkout.status, "completed");
  const [placed] = await db.select().from(orders).where(eq(orders.checkoutId, checkout.id));
  await db.update(paymentAccounts).set({ accepting: false, lastDisconnectedAt: new Date() }).where(eq(paymentAccounts.id, account.id));
  if (operation === "void") {
    const voided = await withOrg(orgId, () => voidAuthorizedOrder(db, orgId, placed.id, { checkout: deps, requestId: randomUUIDv7(), actor: "owner" }));
    assert.equal(voided.financialStatus, "voided");
    assert.equal(fake.captures.size, 0);
    return;
  }
  const paid = captureMethod === "manual" ? await withOrg(orgId, () => captureAuthorizedOrder(db, orgId, placed.id,
    { checkout: deps, requestId: randomUUIDv7(), actor: "owner" })) : placed;
  assert.equal(paid.financialStatus, "paid");
  assert.ok(paid.providerChargeId && fake.captures.has(paid.providerChargeId));
  const hooks = new Hono();
  registerPayPalWebhooks(hooks, db, {
    ARCHWAY_PAYPAL_PARTNER_ENABLED: "1", PAYPAL_PARTNER_REDIRECT_URI: "https://admin.example.org/settings/payments",
    PAYPAL_PARTNER_BN_CODE: "BN", PAYPAL_PARTNER_TEST_CLIENT_ID: "platform",
    PAYPAL_PARTNER_TEST_CLIENT_SECRET: "test-only", PAYPAL_PARTNER_MERCHANT_ID_TEST: "partner",
    PAYPAL_PARTNER_WEBHOOK_ID_TEST: "hook",
  }, fake.fetch);
  async function deliver(type: string, resource: object) {
    const id = randomUUIDv7(), time = new Date().toISOString();
    const body = JSON.stringify({ event_type: type, id, create_time: time, resource: { ...resource, payee: { merchant_id: merchantId } } });
    const headers = { "paypal-transmission-id": id, "paypal-transmission-time": time,
      "paypal-transmission-sig": fakePayPalSignature(id, time, "hook", body), "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT" };
    const send = (payload: string) => hooks.request("/webhooks/paypal/partner", { method: "POST", headers, body: payload });
    assert.equal((await send(body + " ")).status, 401);
    const response = await send(body);
    assert.equal(response.status, 200, type);
    assert.deepEqual(await (await send(body)).json(), { receipt: "duplicate" });
  }
  const capture = fake.captures.get(paid.providerChargeId)!;
  await deliver("PAYMENT.CAPTURE.COMPLETED", capture);
  const dispute = { dispute_id: "D-" + operation, dispute_amount: capture.amount,
    disputed_transactions: [{ seller_transaction_id: paid.providerChargeId }] };
  await deliver("CUSTOMER.DISPUTE.CREATED", dispute);
  await deliver("CUSTOMER.DISPUTE.UPDATED", { ...dispute, seller_response_due_date: new Date().toISOString() });
  await deliver("CUSTOMER.DISPUTE.RESOLVED", { ...dispute, dispute_outcome: { outcome_code: "RESOLVED_SELLER_FAVOUR" } });
  const cases = await db.select().from(disputes).where(eq(disputes.orderId, placed.id));
  assert.deepEqual(cases.map(row => row.outcome), ["won"]);
  const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Owner" });
  const runtime = runtimeFor(db, standaloneGovernance(db), { checkout: deps });
  const admin = adminRoutes(db, { runtime });
  const key = randomUUIDv7();
  for (let i = 0; i < 2; i++) {
    const refund = await admin.request(`/admin/v1/orgs/${orgId}/orders/${placed.id}/refunds`, {
      method: "POST", headers: { authorization: "Bearer " + owner.key, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ amountMinor: 100, reason: "Goodwill" }),
    });
    assert.equal(refund.status, 201, await refund.text());
  }
  assert.equal(fake.refunds.size, 1);
  await deliver("PAYMENT.CAPTURE.REFUNDED", [...fake.refunds.values()][0]);
  assert.equal((await db.select().from(orders).where(eq(orders.id, placed.id)))[0].refundedMinor, 100n);
});

test("Braintree honors express wallet configuration with a no-op payment registration", async context => {
  context.after(shutdownFunctionHost);
  const { db } = t;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const credentials = { merchantId: "fake_merchant", merchantAccountId: "fake_cad", privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const };
  const account = await withOrg(orgId, () => registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true }));
  const child = await withOrg(orgId, () => registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD" }));
  await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  await customizeWallets(orgId, []);
  const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
  const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
  const app = testApp(db, fakeDeps(new FakeStripe(), { paymentsShop: orgId, braintreePrimary: true, braintreeLive: false,
    registry: id => paymentGatewayRegistry(id, [gateway]) }));
  const headers = { origin, "content-type": "application/json" };
  const config = await (await app.request("/checkout/express/config", { headers })).json();
  assert.deepEqual(config.wallets, ["apple_pay", "google_pay", "paypal"]);
  assert.equal(config.fastlaneEnabled, false);
  const response = await app.request("/checkout/express/session", { method: "POST", headers, body: JSON.stringify({
    variantId: "12", quantity: 2, shippingAddress: { ...address, address1: "1 Main St" }, wallet: "paypal", email: "buyer@example.com",
  }) });
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.ok(session.clientToken);
  assert.equal(session.provider, "braintree");
  assert.equal(session.revision, session.sessionId + ".1");
  assert.equal((await app.request(session.checkoutUrl)).status, 200);
  for (const [wallet, type] of [["apple_pay", "ApplePayCard"], ["google_pay", "AndroidPayCard"]]) {
    const body = { variantId: "12", quantity: 1, shippingAddress: { ...address, address1: "1 Main St" }, wallet, email: "buyer@example.com" };
    for (const action of ["quote", "session"]) {
      const response = await app.request("/checkout/express/" + action, { method: "POST", headers, body: JSON.stringify(body) });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      if (action === "quote") continue;
      const url = new URL(result.checkoutUrl);
      const nonce = fake.nonce("card");
      const lookup = fake.paymentMethodNonce.find.bind(fake.paymentMethodNonce);
      fake.paymentMethodNonce.find = async value => ({ ...await lookup(value), type });
      const confirmed = await app.request(url.pathname + "/confirm", { method: "POST",
        headers: { origin: "http://localhost", "content-type": "application/json" },
        body: JSON.stringify({ key: url.searchParams.get("key"), sessionId: result.sessionId, revision: result.revision, nonce, email: body.email }),
      });
      assert.equal(confirmed.status, 200, await confirmed.text());
      fake.paymentMethodNonce.find = lookup;
    }
  }
  assert.equal(fake.sales.length, 2);
});

test("Braintree with Stripe Tax enabled disables express config, quotes, and sessions cleanly", async () => {
  const { db } = t;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const credentials = { merchantId: "fake_bt_tax", merchantAccountId: "fake_cad_tax", privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const };
  const account = await withOrg(orgId, () => registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true }));
  const child = await withOrg(orgId, () => registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD" }));
  await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id, taxMode: "stripe_tax" }).where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
  const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
  const app = testApp(db, fakeDeps(new FakeStripe(), { paymentsShop: orgId, braintreePrimary: true, braintreeLive: false,
    registry: id => paymentGatewayRegistry(id, [gateway]) }));
  const headers = { origin, "content-type": "application/json" };
  const config = await (await app.request("/checkout/express/config", { headers })).json();
  assert.equal(config.enabled, false);
  assert.deepEqual(config.wallets, []);
  for (const action of ["quote", "session"]) {
    const response = await app.request("/checkout/express/" + action, {
      method: "POST",
      headers,
      body: JSON.stringify({ variantId: "12", quantity: 1, shippingAddress: { ...address, address1: "1 Main St" }, wallet: "paypal", email: "buyer@example.com" }),
    });
    assert.equal(response.status, 409, `${action} must fail 409 WALLET_UNAVAILABLE, not 503`);
    assert.equal((await response.json()).error.code, "WALLET_UNAVAILABLE");
  }
});

test("tips are outside Stripe Tax on discounted express quotes and sessions", async () => {
  const { shop, post, item, stripe } = await fixture();
  await post("quote", { ...item, tip: { minor: 1 } }, 400);
  await t.db.insert(shopSettingsRows).values({ orgId: shop.orgId, settings: { "checkout.tippingEnabled": "true" } });
  await t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, shop.orgId));
  stripe.taxAmount = 200;
  const input = { ...item, discountCode: "FIVEOFF", totalMinor: 1, taxMinor: 0 };
  const plain = await post("quote", input);
  const tipped = { ...input, tip: { bps: 1000 } };
  const quote = await post("quote", tipped);
  assert.equal(quote.taxMinor, "200");
  assert.equal(quote.taxMinor, plain.taxMinor);
  assert.equal(quote.tipMinor, "150");
  assert.equal(quote.totalMinor, "2350");
  assert.deepEqual((await post("session", tipped)).totals, quote);
});

test("a gift card is quoted without a hold and applied once to the real checkout", async () => {
  const { shop, post } = await fixture();
  await t.db.insert(shopSettingsRows).values({ orgId: shop.orgId, settings: { "checkout.tippingEnabled": "true" } });
  const code = "EXPRCARD00000001";
  await withTx(t.db, tx => issueGiftCard(tx, shop.orgId, {
    initialMinor: 1000, currency: "CAD", codeSha256: codeHash(code), lastCharacters: code.slice(-4), expiresAt: null, note: null,
  }, "test", randomUUIDv7()));
  const made = await writeCart(shop.ctx, { kind: "create", input: {
    lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], giftCardCodes: [code],
  } });
  assert.ok(made.cart);
  const input = { cartToken: cartGid(made.cart.credentials), shippingAddress: { ...address, address1: "1 Main St" } };
  const quote = await post("quote", input);
  assert.equal(quote.totalMinor, "1500");
  assert.equal(quote.giftCardMinor, "1000");
  const tipped = { ...input, tip: { minor: "123" } };
  const priced = await post("quote", tipped);
  assert.equal(priced.totalMinor, "1623");
  assert.equal(priced.tipMinor, "123");
  assert.deepEqual((await post("session", tipped)).totals, priced);
  const [row] = await t.db.select().from(checkouts).where(eq(checkouts.orgId, shop.orgId));
  assert.equal(row.giftCardMinor, 1000n);
  assert.equal(row.totalMinor, 2623n);
});

test("Zonos prices a redacted wallet address before freezing the full DDP destination", async () => {
  const { shop, cart, port, deps } = await zonosCart(t.db);
  const app = testApp(t.db, { ...deps, paymentsShop: shop.orgId });
  let checkedLocks = false;
  const previewPort: typeof port = {
    ...port,
    async quote(input, options) {
      await t.db.transaction(async tx => {
        const rows = await tx.select().from(carts).where(eq(carts.id, cart.id)).for("update", { noWait: true });
        const levels = await tx.select().from(inventoryLevels).where(eq(inventoryLevels.orgId, shop.orgId)).for("update", { noWait: true });
        checkedLocks = rows.length === 1 && levels.length > 0;
      });
      return port.quote(input, options);
    },
  };
  const send = async (action: string, shippingAddress: object) => {
    const response = await withOrg(shop.orgId, () => withLandedCostPort(action === "quote" ? previewPort : port, () =>
      app.request("/checkout/express/" + action, { method: "POST", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ cartToken: cartGid(cart), shippingAddress }) })));
    if (action === "quote") assert.ok(checkedLocks, "cart and inventory must be unlocked during the provider call");
    assert.equal(response.status, 200);
    return response.json();
  };
  const quote = await send("quote", address);
  assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
  assert.deepEqual(await t.db.select().from(checkouts).where(eq(checkouts.orgId, shop.orgId)), []);
  assert.deepEqual(await t.db.select().from(landedCostOperations).where(eq(landedCostOperations.orgId, shop.orgId)), []);
  assert.equal(deps.stripe.sessions.size, 0);
  assert.equal(quote.taxMinor, "0");
  assert.notEqual(quote.dutyMinor, "0");
  const session = await send("session", { ...address, address1: "1 King St", lastName: "Lovelace" });
  assert.deepEqual(session.totals, quote);
  const [row] = await t.db.select().from(checkouts).where(eq(checkouts.id, session.checkoutId));
  assert.equal(row.landedCostMode, "ddp");
  assert.equal(quote.importTaxMinor, String(row.importTaxMinor));
  assert.equal(quote.customsFeeMinor, String(row.customsFeeMinor));
  assert.equal(quote.totalMinor, String(row.totalMinor));
});

test("a verified engine host prices the requested market and rejects another shop's cart", async () => {
  const { orgId, A } = await seedShop(t.db);
  const other = await seedShop(t.db);
  const cart = await newCart(other, [{ variant: other.A, quantity: 1 }]);
  await t.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, 'express.test', true)", [orgId]);
  await t.db.insert(shopSettingsRows).values({ orgId, settings: {
    "urls.publicUrl": "https://express.test", "urls.storefrontUrl": "https://shop.test", "stripe.publishableKey": "pk_test_fixture",
    "checkout.shippingCountries": "CA,US",
  } });
  await withTx(t.db, tx => createMarket(tx, orgId, {
    name: "America", handle: "usa", countries: ["US"], currency: "USD", exchangeRate: { rate: "0.75", source: "test" },
  }));
  const stripe = new FakeStripe();
  const app = await createShopApp(t.db, { env: {}, forShop(_orgId, checkout) { checkout.stripe = stripe; } });
  const url = "https://express.test/checkout/express/";
  const headers = { origin: "https://shop.test", "content-type": "application/json" };
  assert.equal((await app.request(url + "quote", { method: "OPTIONS", headers })).status, 204);
  const config = await app.request(url + "config?marketHandle=usa", { headers });
  assert.equal(config.status, 200);
  assert.equal((await config.json()).currency, "USD");
  const quote = (source: object) => app.request(url + "quote", { method: "POST", headers,
    body: JSON.stringify({ ...source, marketHandle: "usa", shippingAddress: { countryCode: "US" } }) });
  assert.equal((await quote({ cartToken: cartGid(cart) })).status, 409);
  const response = await quote({ variantId: A.id, quantity: 1 });
  assert.equal(response.status, 200);
  const price = await response.json();
  assert.equal(price.currency, "USD");
  assert.equal(price.subtotalMinor, "1500");
});

for (const Fake of [FakeAvalara, FakeAnrok]) {
  test(`${Fake.name} disables express config, quotes and sessions`, async ctx => {
    const fake = new Fake();
    const baseUrl = await fake.start();
    ctx.after(() => fake.stop());
    const tax = fake instanceof FakeAvalara
      ? avalaraTaxProvider({ ...fake.credentials, environment: "sandbox" }, { baseUrl, env: {} })
      : anrokTaxProvider({ ...fake.credentials, environment: "sandbox" }, { baseUrl, env: {} });
    const { orgId, A } = await seedShop(t.db);
    const account = await withOrg(orgId, () => registerTaxAccount(t.db, orgId, { taxProvider: tax.id, accountRef: tax.accountRef! }));
    await t.db.update(shops).set({ taxProvider: tax.id, taxAccountId: account.id }).where(eq(shops.orgId, orgId));
    const app = testApp(t.db, fakeDeps(new FakeStripe(), { tax, paymentsShop: orgId }));
    const headers = { origin, "content-type": "application/json" };
    const config = await (await app.request("/checkout/express/config", { headers })).json();
    assert.equal(config.enabled, false);
    assert.deepEqual(config.wallets, []);
    for (const action of ["quote", "session"]) {
      const response = await app.request("/checkout/express/" + action, { method: "POST", headers,
        body: JSON.stringify({ variantId: A.gid, quantity: 1, shippingAddress: address }) });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error.code, "WALLET_UNAVAILABLE");
    }
  });
}

test("a fully discounted free order goes to its receipt without a wallet charge", async () => {
  const shop = await seedShop(t.db, { flatShippingMinor: 0n });
  const stripe = new FakeStripe();
  const app = testApp(t.db, fakeDeps(stripe, { paymentsShop: shop.orgId }));
  const response = await app.request("/checkout/express/session", { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ variantId: shop.A.id, quantity: 1, discountCode: "FREE", email: "buyer@example.com",
      shippingAddress: { ...address, address1: "1 Main St", lastName: "Buyer" } }) });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.totals.totalMinor, "0");
  assert.equal(new URL(result.checkoutUrl).pathname, "/orders/thanks");
  assert.equal(stripe.sessions.size, 0);
});

test("express checkout quotes and applies store credit alone, with gift cards, and for 100% coverage", async () => {
  const { shop, post, stripe } = await fixture();
  const { orgId } = shop;
  const email = "credit-express@example.test";
  const customerId = randomUUIDv7();
  await t.db.insert(customers).values({ orgId, id: customerId, legacyId: 9001n, email, firstName: "Ada", lastName: "Lovelace" });
  const clientId = "express-credit-client-" + randomUUIDv7();
  await t.db.insert(customerAccountClients).values({ orgId, id: randomUUIDv7(), clientId, redirectUris: ["https://store.example.test/cb"] });
  const { accessToken } = await withTx(t.db, tx => issueTokens(tx, orgId, customerId, clientId, new Date(), "openid email customer-account-api:full", randomUUIDv7()));
  await t.db.insert(storeCreditEntries).values({
    orgId, id: randomUUIDv7(), customerId, kind: "credit", currency: "CAD", amountMinor: 1000n, expiresAt: null, requestId: randomUUIDv7(),
  });

  // 1. Partial store credit (CAD 10.00 against CAD 25.00 = CAD 20.00 item + CAD 5.00 shipping)
  const partial = await writeCart(shop.ctx, {
    kind: "create",
    input: {
      lines: [{ merchandiseId: shop.A.gid, quantity: 1 }],
      buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken },
    },
  });
  assert.ok(partial.cart);
  await t.db.update(carts).set({ useStoreCredit: true }).where(eq(carts.id, partial.cart.cart.id));
  const partialInput = { cartToken: cartGid(partial.cart.credentials), shippingAddress: { ...address, address1: "1 Main St", lastName: "Lovelace" } };
  const partialQuote = await post("quote", partialInput);
  assert.equal(partialQuote.storeCreditMinor, "1000");
  assert.equal(partialQuote.giftCardMinor, "0");
  assert.equal(partialQuote.totalMinor, "1500");
  assert.deepEqual(await t.db.select().from(storeCreditHolds).where(eq(storeCreditHolds.orgId, orgId)), [], "quote must not hold store credit");
  const partialSession = await post("session", partialInput);
  assert.deepEqual(partialSession.totals, partialQuote);
  const [partialRow] = await t.db.select().from(checkouts).where(eq(checkouts.id, partialSession.checkoutId));
  assert.equal(partialRow.storeCreditMinor, 1000n);
  assert.equal(partialRow.totalMinor, 2500n);

  // 2. Combined gift card (CAD 6.00) + store credit (CAD 10.00) on a fresh cart (CAD 25.00 total -> CAD 9.00 due)
  const giftCode = "EXPRCRED00000002";
  await withTx(t.db, tx => issueGiftCard(tx, orgId, {
    initialMinor: 600, currency: "CAD", codeSha256: codeHash(giftCode), lastCharacters: giftCode.slice(-4), expiresAt: null, note: null,
  }, "test", randomUUIDv7()));
  const combo = await writeCart(shop.ctx, {
    kind: "create",
    input: {
      lines: [{ merchandiseId: shop.B.gid, quantity: 2 }],
      giftCardCodes: [giftCode],
      buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken },
    },
  });
  assert.ok(combo.cart);
  await t.db.update(carts).set({ useStoreCredit: true }).where(eq(carts.id, combo.cart.cart.id));
  // Release earlier hold so the full CAD 10.00 is available for the combo quote
  await t.db.delete(storeCreditHolds).where(eq(storeCreditHolds.orgId, orgId));
  const comboInput = { cartToken: cartGid(combo.cart.credentials), shippingAddress: { ...address, address1: "1 Main St", lastName: "Lovelace" } };
  const comboQuote = await post("quote", comboInput);
  assert.equal(comboQuote.giftCardMinor, "600");
  assert.equal(comboQuote.storeCreditMinor, "1000");
  assert.equal(comboQuote.totalMinor, "900");

  // 3. 100% store credit coverage places directly without creating a Stripe session
  await t.db.insert(storeCreditEntries).values({
    orgId, id: randomUUIDv7(), customerId, kind: "credit", currency: "CAD", amountMinor: 2000n, expiresAt: null, requestId: randomUUIDv7(),
  });
  const full = await writeCart(shop.ctx, {
    kind: "create",
    input: {
      lines: [{ merchandiseId: shop.B.gid, quantity: 2 }],
      buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken },
    },
  });
  assert.ok(full.cart);
  await t.db.update(carts).set({ useStoreCredit: true }).where(eq(carts.id, full.cart.cart.id));
  const sessionsBefore = stripe.sessions.size;
  const fullInput = { cartToken: cartGid(full.cart.credentials), shippingAddress: { ...address, address1: "1 Main St", lastName: "Lovelace" } };
  const fullQuote = await post("quote", fullInput);
  assert.equal(fullQuote.storeCreditMinor, "2500");
  assert.equal(fullQuote.totalMinor, "0");
  const fullSession = await post("session", fullInput);
  assert.equal(fullSession.provider, null);
  assert.deepEqual(fullSession.totals, fullQuote);
  assert.equal(new URL(fullSession.checkoutUrl).pathname, "/orders/thanks");
  assert.equal(stripe.sessions.size, sessionsBefore);
});
