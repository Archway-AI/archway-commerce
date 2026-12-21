import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { orders, paymentTransactions, shops, shopDomains } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { pollBraintreeTransactions } from "../payments/braintree-poller.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { replayScheduledShops } from "../ops/stripe-replay-worker.ts";
import { withOrg } from "../db/org-scope.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { routeRequest } from "../shop/resolve.ts";
import { assetUrl } from "./asset-names.ts";
import { checkoutDepsFor } from "./config.ts";
import { newCart, seedShop, testApp, testDatabase } from "./test-support.ts";

test("Braintree checkout grants, wallet CSP, sale and lost-response recovery through the poller", async t => {
  const { db, drop } = await testDatabase("btcheckout");
  t.after(drop);
  const shop = await seedShop(db), other = await seedShop(db);
  const { orgId } = shop;
  await db.insert(shopDomains).values({ orgId: other.orgId, host: "another.example", verified: true });
  const credentials = { merchantId: "fake_merchant", merchantAccountId: "fake_cad", privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const };
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true });
  const child = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD" });
  await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
  const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
  const settings = { ...settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree" }), braintree: credentials };
  assert.deepEqual(paymentsFromSettings(settings, {}).registry(orgId, { db, route }).get(child.id)?.route, route);
  const scheduled = await paymentsFromSettings(settings, {}).scheduledRegistry!(db,orgId);
  assert.deepEqual(scheduled.get(child.id)?.route,route);
  const app = testApp(db, { ...checkoutDepsFor({}, settings, paymentsFromSettings(settings, {}, [gateway])), paymentsShop: orgId });
  const asset = await app.request(assetUrl("providers/braintree.js"));
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("cache-control")!, /immutable/);
  for (const scenario of ["card", "paypal", "delayed"] as const) {
    const method = scenario === "delayed" ? "card" : scenario;
    if (scenario === "delayed") {
      const sale = fake.transaction.sale;
      fake.transaction.sale = async params => {
        const result = await sale(params);
        const transaction = result.transaction!;
        fake.transactions.get(transaction.id)!.status = transaction.status = "settlement_pending";
        return result;
      };
    }
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "buyer@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const path = `/checkouts/cn/${cart.token}`;
    const response = await app.request(`${path}?key=${cart.key}`);
    const page = await response.text();
    assert.equal(response.status, 200, page.slice(0, 1500));
    assert.ok(page.includes(assetUrl("providers/braintree.js")));
    const attr = (name: string) => new RegExp(`data-${name}="([^"]+)"`).exec(page)![1];
    const { handle } = JSON.parse(attr("provider-config").replaceAll("&quot;", '"'));
    const resume = await app.request(`${path}?key=${cart.key}&wallet_return=${handle}`);
    assert.equal(resume.status, 200);
    assert.ok((await resume.text()).includes(attr("session-id")));
    assert.notEqual((await app.request(`${path}?key=${cart.key}&wallet_return=wrong`)).status, 200);
    const csp = response.headers.get("content-security-policy")!;
    assert.ok(csp.includes(`'nonce-${attr("csp-nonce")}'`));
    assert.match(csp, /api.sandbox.braintreegateway.com/);
    assert.doesNotMatch(csp, /stripe|cardinal|unsafe-inline|https:\/\/api\.braintreegateway/);
    const body = { key: cart.key, sessionId: attr("session-id"), revision: attr("revision") };
    const request = (action: string, extra = {}, origin = "http://localhost", host = "http://localhost") =>
      new Request(host + path + "/" + action, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ ...body, ...extra }) });
    assert.equal((await routeRequest(db, request("grant"))).kind, "shop");
    assert.equal((await app.request(request("grant", {}, "https://wrong.example"))).status, 403);
    assert.equal((await app.request(request("grant", {}, "https://another.example", "https://another.example"))).status, 404);
    assert.equal((await app.request(request("grant", { key: "wrong" }))).status, 404);
    assert.equal((await app.request(request("grant", { sessionId: "wrong" }))).status, 404);
    assert.equal((await app.request(request("grant", { revision: "stale" }))).status, 409);
    const grant = await app.request(request("grant"));
    assert.equal(grant.status, 200);
    assert.equal(grant.headers.get("cache-control"), "no-store");
    assert.equal(grant.headers.get("referrer-policy"), "no-referrer");
    const data = await grant.json() as Record<string, string>;
    assert.ok(data.clientToken && !page.includes(data.clientToken));
    assert.equal(data.merchantAccountId, credentials.merchantAccountId);
    assert.equal(data.revision, body.revision);
    const args = { email: "buyer@example.org", nonce: fake.nonce(method) };
    if (method === "paypal") fake.loseNextResponse = true;
    assert.equal((await app.request(request("confirm", { ...args, revision: "stale" }))).status, 409);
    assert.equal((await app.request(request("confirm", args))).status, 200);
    assert.ok((await app.request(request("confirm", args))).status >= 400);
    const tx = [...fake.transactions.values()].at(-1)!;
    assert.equal(tx.method, method);
    fake.settle(tx.id);
    if (scenario === "delayed") {
      const placed = () => db.select().from(orders).where(eq(orders.providerPaymentId, tx.id));
      assert.deepEqual(await placed(), []);
      const xml = `<notification><timestamp type="datetime">${new Date().toISOString()}</timestamp><kind>transaction_settled</kind>
        <subject><transaction><id>${tx.id}</id><type>sale</type><merchant-account-id>fake_cad</merchant-account-id>
        <currency-iso-code>CAD</currency-iso-code><amount>${tx.amount}</amount></transaction></subject></notification>`;
      const response = await withOrg(orgId, () => withShopSettings(orgId, settings, () =>
        app.request(`/webhooks/payments/braintree/${orgId}`, { method: "POST", body: new URLSearchParams(fake.signWebhook(xml)) })));
      assert.equal(response.status, 200);
      assert.equal((await replayScheduledShops(db)).processed, 1);
      assert.equal((await placed())[0]?.financialStatus, "paid");
    }
    await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 1000));
    const [order] = await db.select().from(orders).where(eq(orders.providerPaymentId, tx.id));
    assert.equal(order?.financialStatus, "paid");
    assert.equal(order.stripePaymentIntentId, null);
    assert.equal(order.stripeCheckoutSessionId, null);
    const transactions = await db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id));
    assert.deepEqual(transactions.map(t => [t.provider, t.kind, t.status]), [["braintree", "sale", "succeeded"]]);
    assert.equal((await app.request("/orders/status?checkout_handle=" + handle)).status, 200);
    assert.equal((await app.request("/orders/thanks?checkout_handle=" + handle)).status, 200);
  }
  assert.equal(fake.sales.length, 3);
});

test("Hosted Fields, PayPal and Venmo return tokenize through the SDK, with stale and failed loads locked", async t => {
  const url = new URL("./assets/providers/braintree.js", import.meta.url);
  const { createAdapter } = await import(url.href);
  const cspNonce = "base64-test-nonce";
  const requests: string[] = [];
  let submitted = 0, tornDown = 0;
  const elements = {
    "#pay": { disabled: false }, "#checkout-form": { requestSubmit() { submitted++; } },
    "#payment-element": { replaceChildren() {}, append() {} }, "#express-element": { replaceChildren() {}, append() {} },
  };
  const root = {
    querySelector: (s: keyof typeof elements) => elements[s],
    dataset: {
      amount: "12.34", currency: "USD", revision: "r1", cspNonce, sessionId: "bt_sess_demo",
      providerConfig: JSON.stringify({ provider: "braintree", methods: ["card", "paypal", "venmo"], handle: "abc", grantPath: "/checkouts/cn/cart/grant" }),
    },
  };
  const client = { teardown() { tornDown++; } };
  let approve!: (data: object) => Promise<void>, createOrder!: () => void;
  let venmoReturn = false;
  const sdk = {
    client: { create({ authorization }: { authorization: string }) { assert.equal(authorization, "grant"); return client; } },
    hostedFields: { create(args: { client: object; fields: object }) {
      assert.equal(args.client, client);
      assert.deepEqual(Object.keys(args.fields), ["number", "expirationDate", "cvv"]);
      return { tokenize: () => ({ nonce: "card" }) };
    } },
    paypalCheckout: { create: () => ({
      loadPayPalSDK(args: object) { assert.deepEqual(args, { intent: "capture", currency: "USD", dataAttributes: { "csp-nonce": cspNonce } }); },
      createPayment(args: object) { assert.deepEqual(args, { flow: "checkout", intent: "capture", currency: "USD", amount: "12.34" }); },
      async tokenizePayment() { return { nonce: "paypal" }; },
    }) },
    venmo: { create: () => ({
      isBrowserSupported: () => true, hasTokenizationResult: () => venmoReturn, tokenize: () => ({ nonce: "venmo" }),
    }) },
  };
  const paypal = {
    FUNDING: { PAYPAL: "paypal" },
    Buttons(args: { onApprove: typeof approve; createOrder: typeof createOrder }) {
      approve = args.onApprove;
      createOrder = args.createOrder;
      return { isEligible: () => true, render() {} };
    },
  };
  Object.assign(globalThis, { location: { search: "?key=cartKey&wallet_return=abc" }, window: { braintree: sdk, paypal },
    document: { createElement: () => ({ setAttribute() {}, addEventListener() {} }) } });
  t.after(() => { for (const key of ["location", "window", "document"]) Reflect.deleteProperty(globalThis, key); });
  let revision = "r1";
  const request = async (path: string, init: RequestInit) => {
    assert.equal(init.cache, "no-store");
    assert.equal(init.referrerPolicy, "no-referrer");
    if (path.endsWith("/grant")) return Response.json({ provider: "braintree", revision, clientToken: "grant", merchantAccountId: "merchant" });
    assert.equal(path, "/checkouts/cn/cart/confirm");
    requests.push(JSON.parse(String(init.body)).nonce);
    return Response.json({ state: "pending" });
  };
  const modules: string[] = [];
  const loader = async (name: string, nonce: string) => { assert.equal(nonce, cspNonce); modules.push(name); };
  const adapter = createAdapter({ root, request, loader, loadError: "unavailable" });
  await adapter.ready();
  assert.deepEqual(modules, ["client", "card", "paypal", "venmo", "dataCollector"]);
  await adapter.mount();
  await adapter.update("r1");
  await adapter.updateEmail("buyer@example.org");
  await adapter.confirm();
  createOrder();
  await approve({});
  await adapter.confirm();
  venmoReturn = true;
  (await adapter.mount()).onExpressConfirm();
  assert.equal(submitted, 2);
  assert.equal(tornDown, 1);
  await adapter.confirm();
  assert.deepEqual(requests, ["card", "paypal", "venmo"]);
  await assert.rejects(adapter.update("r2"), /no longer active/);
  await assert.rejects(adapter.confirm());
  revision = "stale";
  await assert.rejects(adapter.mount(), /no longer active/);
  const broken = createAdapter({ root, request, loader: () => Promise.reject(new Error("untrusted")), loadError: "unavailable" });
  await assert.rejects(broken.ready(), /unavailable/);
  assert.equal(elements["#pay"].disabled, true);
  assert.equal(broken.hasActions(), false);
});

test("TAX-02 a shop whose prices include tax charges the gross it shows through Braintree once", async t => {
  const { db, drop } = await testDatabase("btincl");
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const credentials = { merchantId: "fake_merchant", merchantAccountId: "fake_cad", privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const };
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true });
  const child = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD" });
  await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id, pricesIncludeTax: true }).where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
  const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
  const settings = { ...settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree" }), braintree: credentials };
  const app = testApp(db, { ...checkoutDepsFor({}, settings, paymentsFromSettings(settings, {}, [gateway])), paymentsShop: orgId });
  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 2 }], [], "buyer@example.org",
    { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
  const path = `/checkouts/cn/${cart.token}`;
  const page = await (await app.request(`${path}?key=${cart.key}`)).text();
  const attr = (name: string) => new RegExp(`data-${name}="([^"]+)"`).exec(page)![1];
  const body = { key: cart.key, sessionId: attr("session-id"), revision: attr("revision") };
  const request = (action: string, extra = {}) =>
    new Request("http://localhost" + path + "/" + action, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ ...body, ...extra }) });
  assert.equal((await app.request(request("grant"))).status, 200);
  assert.equal((await app.request(request("confirm", { email: "buyer@example.org", nonce: fake.nonce("card") }))).status, 200);
  const tx = [...fake.transactions.values()].at(-1)!;
  fake.settle(tx.id);
  await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 1000));
  const [order] = await db.select().from(orders).where(eq(orders.providerPaymentId, tx.id));
  assert.deepEqual([order.taxesIncluded, order.totalMinor, order.taxMinor, order.shippingTaxMinor, order.subtotalMinor, order.financialStatus], [true, 4_500n, 0n, 0n, 4_000n, "paid"]);
  assert.deepEqual(fake.sales.map((sale) => sale.amount), ["45.00"], "one sale, for the gross");
  const transactions = await db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id));
  assert.deepEqual(transactions.map(row => [row.kind, row.amountMinor]), [["sale", 4_500n]]);
});
