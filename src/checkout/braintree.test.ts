import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createApp as registerApp, installApp } from "../apps/store.ts";
import { type Db, withTx } from "../db/client.ts";
import { shutdownFunctionHost } from "../functions/host.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import type { Json } from "../orders/test-support.ts";
import { createApp } from "../server.ts";
import { carts, checkouts, functionRuns, inventoryLevels, orders, paymentTransactions, shops, shopDomains, variants } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { pollBraintreeTransactions } from "../payments/braintree-poller.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { replayScheduledShops } from "../ops/stripe-replay-worker.ts";
import { withOrg } from "../db/org-scope.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { routeRequest } from "../shop/resolve.ts";
import { fromMinor, subtractMinor } from "../money/money.ts";
import { assetUrl } from "./asset-names.ts";
import { resumeBraintree, venmoClientOptions } from "./braintree.ts";
import { checkoutDepsFor } from "./config.ts";
import { newCart, seedShop, testApp, testDatabase } from "./test-support.ts";

async function braintreeFixture(db: Db, orgId: string) {
  const credentials = { merchantId: "fake_merchant", merchantAccountId: "fake_cad", privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const };
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true });
  const child = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD" });
  await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
  const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
  const settings = { ...settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree" }), braintree: credentials };
  const deps = { ...checkoutDepsFor({}, settings, paymentsFromSettings(settings, {}, [gateway])), paymentsShop: orgId };
  return { credentials, route, child, fake, gateway, settings, deps };
}

test("app activation pins wallet placement through return, nonce verification and deactivation", async t => {
  const { db, drop } = await testDatabase("payment_activation");
  t.after(drop);
  t.after(shutdownFunctionHost);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const { deps, fake } = await braintreeFixture(db, orgId);
  const app = await createApp(db, deps);
  const owner = testKey("payment-app-deployer");
  await seedKey(db, orgId, owner);
  const { id, token } = await withTx(db, async tx => {
    const scopes = ["write_payment_customizations"];
    const installed = await registerApp(tx, orgId, { title: "Wallet control", kind: "custom", scopes }, "owner");
    const grant = await installApp(tx, orgId, installed.id, scopes, { display: "owner", keyId: null }, { merge: false });
    return { id: installed.id, token: grant.token!.token };
  });
  const operations = [
    { paymentMethodHide: { paymentMethodId: "gid://shopify/PaymentCustomizationPaymentMethod/paypal", placements: ["ACCELERATED_CHECKOUT"] } },
    { paymentMethodRename: { paymentMethodId: "gid://shopify/PaymentCustomizationPaymentMethod/card", name: "Pay by card" } },
  ];
  const deployed = await app.request(`/admin/v1/orgs/${orgId}/functions`, {
    method: "POST", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" },
    body: JSON.stringify({
      appId: id, handle: "wallet-control", apiType: "payment_customization", target: "cart.payment-methods.transform.run", title: "Wallet control",
      inputQuery: "query { paymentMethods { id name placements } cart { cost { totalAmount { amount } } } }",
      wasmBase64: Buffer.from(staticOutputWasm(JSON.stringify({ operations }))).toString("base64"),
    }),
  });
  assert.equal(deployed.status, 201, await deployed.text());

  async function mutate(query: string, variables = {}) {
    const res = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json() as Json;
    assert.equal(body.errors, undefined, JSON.stringify(body));
    assert.deepEqual(body.data.result.userErrors, []);
    return body.data.result;
  }
  const { paymentCustomization } = await mutate(`mutation {
    result:paymentCustomizationCreate(paymentCustomization:{title:"Hide express PayPal",functionHandle:"wallet-control",enabled:true}) {
      paymentCustomization { id enabled shopifyFunction { id handle } } userErrors { code message }
    }
  }`);
  assert.equal(paymentCustomization.enabled, true);
  assert.equal(paymentCustomization.shopifyFunction.handle, "wallet-control");

  const email = "buyer@example.org";
  async function open() {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], email,
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const path = `/checkouts/cn/${cart.token}`;
    const page = async (handle?: string) => {
      const response = await app.request(`${path}?key=${cart.key}${handle ? "&wallet_return=" + handle : ""}`);
      const html = await response.text();
      assert.equal(response.status, 200, html.slice(0, 200));
      const attr = (name: string) => new RegExp(`data-${name}="([^"]+)"`).exec(html)![1];
      const config = JSON.parse(attr("provider-config").replaceAll("&quot;", '"'));
      return { config, sessionId: attr("session-id"), revision: attr("revision") };
    };
    const { config, sessionId, revision } = await page();
    const confirm = (nonce: string) => app.request(path + "/confirm", {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ key: cart.key, sessionId, revision, email, nonce }),
    });
    return { config, confirm, resume: () => page(config.handle) };
  }
  const first = await open();
  assert.deepEqual(first.config.methods, ["card"]);
  assert.deepEqual(first.config.methodLabels, { card: "Pay by card" });
  const [run] = await db.select().from(functionRuns).where(eq(functionRuns.orgId, orgId));
  assert.equal(run.status, "success");
  assert.equal((run.inputJson as Json).cart.cost.totalAmount.amount, "15.00");
  assert.deepEqual((run.inputJson as Json).paymentMethods.map((m: Json) => [m.name, m.placements]), [
    ["Credit card", ["PAYMENT_METHOD"]], ["PayPal", ["ACCELERATED_CHECKOUT"]],
  ]);
  assert.equal(run.functionId, paymentCustomization.shopifyFunction.id);
  assert.equal(run.paymentCustomizationId, paymentCustomization.id.split("/").at(-1));
  const toggle = `mutation($id:ID!,$enabled:Boolean!) {
    result:paymentCustomizationActivation(ids:[$id],enabled:$enabled) { ids userErrors { code message } }
  }`;
  await mutate(toggle, { id: paymentCustomization.id, enabled: false });
  assert.deepEqual((await first.resume()).config.methods, ["card"]);
  assert.equal((await first.confirm(fake.nonce("paypal"))).status, 409);
  assert.equal(fake.sales.length, 0);
  assert.equal((await first.confirm(fake.nonce("card"))).status, 200);
  assert.equal(fake.sales.length, 1);
  const second = await open();
  assert.deepEqual(second.config.methods, ["card", "paypal"]);
  assert.equal(second.config.methodLabels, undefined);
  assert.equal((await second.confirm(fake.nonce("paypal"))).status, 200);
  await mutate(toggle, { id: paymentCustomization.id, enabled: true });
  assert.deepEqual((await open()).config.methods, ["card"]);
});

test("Braintree checkout grants, wallet CSP, sale and lost-response recovery through the poller", async t => {
  const { db, drop } = await testDatabase("btcheckout");
  t.after(drop);
  const shop = await seedShop(db), other = await seedShop(db);
  const { orgId } = shop;
  await db.insert(shopDomains).values({ orgId: other.orgId, host: "another.example", verified: true });
  const { credentials, route, child, fake, gateway, settings, deps } = await braintreeFixture(db, orgId);
  assert.deepEqual(paymentsFromSettings(settings, {}).registry(orgId, { db, route }).get(child.id)?.route, route);
  const scheduled = await paymentsFromSettings(settings, {}).scheduledRegistry!(db,orgId);
  assert.deepEqual(scheduled.get(child.id)?.route,route);
  const app = testApp(db, deps);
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
  const labels: unknown[] = [];
  const walletOrder: string[] = [];
  const elements = {
    "#pay": { disabled: false }, "#checkout-form": { requestSubmit() { submitted++; } },
    "#payment-element": {
      replaceChildren() { labels.length = 0; }, append(...nodes: unknown[]) { labels.push(...nodes); },
    },
    "#express-element": {
      replaceChildren() { walletOrder.length = 0; },
      prepend(button: { textContent: string }) { walletOrder.unshift(button.textContent); },
    },
  };
  const root = {
    querySelector: (s: keyof typeof elements) => elements[s],
    dataset: {
      amount: "12.34", currency: "USD", revision: "r1", cspNonce, sessionId: "bt_sess_demo",
      providerConfig: JSON.stringify({ provider: "braintree", methods: ["card", "venmo", "paypal"], methodLabels: { card: "Card <safe>", venmo: "App wallet" }, handle: "abc", grantPath: "/checkouts/cn/cart/grant" }),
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
      return { isEligible: () => true, render() { walletOrder.push("PayPal"); } };
    },
  };
  Object.assign(globalThis, { location: { search: "?key=cartKey&wallet_return=abc" }, window: { braintree: sdk, paypal },
    document: { createElement: (tag: string) => {
      const attrs: Record<string, string> = {};
      const children: unknown[] = [];
      return { tag, className: "", id: "", textContent: "", attrs, children,
        setAttribute(k: string, v: string) { attrs[k] = v; },
        addEventListener() {},
        append(...nodes: unknown[]) { children.push(...nodes); },
      };
    } } });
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
  assert.deepEqual(modules, ["client", "card", "venmo", "paypal", "dataCollector"]);
  await adapter.mount();
  assert.equal(labels[0], "Card <safe>");
  const fieldWrappers = labels.slice(1) as { tag: string; className: string; children: { tag: string; textContent: string; id: string; className: string; attrs: Record<string, string> }[] }[];
  assert.equal(fieldWrappers.length, 3);
  assert.deepEqual(fieldWrappers.map(f => [f.tag, f.className, f.children[0].tag, f.children[0].textContent, f.children[0].attrs.for, f.children[1].id, f.children[1].className]), [
    ["div", "field", "label", "Card number", "bt-field-number", "bt-field-number", "hosted-field"],
    ["div", "field", "label", "Expiration date", "bt-field-expirationDate", "bt-field-expirationDate", "hosted-field"],
    ["div", "field", "label", "Security code", "bt-field-cvv", "bt-field-cvv", "hosted-field"],
  ]);
  assert.deepEqual(walletOrder, ["App wallet", "PayPal"]);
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
  const { fake, gateway, deps } = await braintreeFixture(db, orgId);
  await db.update(shops).set({ pricesIncludeTax: true }).where(eq(shops.orgId, orgId));
  const app = testApp(db, deps);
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

test("Braintree card decline releases checkout stock and cart so shopper can retry cleanly", async t => {
  const { db, drop } = await testDatabase("btdecline");
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const { fake, deps } = await braintreeFixture(db, orgId);
  const app = testApp(db, deps);
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "buyer@example.org",
    { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
  const path = `/checkouts/cn/${cart.token}`;
  const openPage = async () => {
    const res = await app.request(`${path}?key=${cart.key}`);
    const html = await res.text();
    assert.equal(res.status, 200, html.slice(0, 400));
    const attr = (name: string) => new RegExp(`data-${name}="([^"]+)"`).exec(html)![1];
    return { sessionId: attr("session-id"), revision: attr("revision") };
  };

  // First attempt: processor declines the card.
  const first = await openPage();
  fake.declineNext = true;
  const declined = await app.request(`${path}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify({ key: cart.key, ...first, email: "buyer@example.org", nonce: fake.nonce("card") }),
  });
  assert.equal(declined.status, 402);
  assert.deepEqual(await declined.json(), {
    code: "payment_declined",
    error: "Your payment was declined. Try another payment method.",
  });

  // Stock reservation and cart lock must be released immediately after a definitive refusal.
  const [firstCheckout] = await db.select().from(checkouts).where(eq(checkouts.providerSessionId, first.sessionId));
  assert.equal(firstCheckout.status, "expired");
  const [cartRow] = await db.select().from(carts).where(eq(carts.id, firstCheckout.cartId));
  assert.equal(cartRow.status, "open");
  const levels = await db.select().from(inventoryLevels).where(eq(inventoryLevels.orgId, orgId));
  assert.ok(levels.every(level => level.reserved === 0), "declined checkout must release reserved stock");

  // Second attempt: shopper opens checkout again on the same cart and pays with a good card without a 409 conflict.
  const retry = await openPage();
  assert.notEqual(retry.sessionId, first.sessionId);
  const succeeded = await app.request(`${path}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify({ key: cart.key, ...retry, email: "buyer@example.org", nonce: fake.nonce("card") }),
  });
  assert.equal(succeeded.status, 200, await succeeded.text());
  const tx = [...fake.transactions.values()].at(-1)!;
  const [order] = await db.select().from(orders).where(eq(orders.providerPaymentId, tx.id));
  assert.equal(order?.financialStatus, "paid");
});

test("Braintree paymentPage and Venmo grant subtract giftCardMinor from totalMinor on manual-capture checkouts", async t => {
  const { db, drop } = await testDatabase("btgiftminor");
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  await db.update(shops).set({ country: "US", currency: "USD", captureMethod: "manual" }).where(eq(shops.orgId, orgId));
  await db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, orgId));
  const credentials = {
    merchantId: "fake_merchant_us",
    merchantAccountId: "fake_usd",
    privateKey: "fake_private",
    publicKey: "fake_public",
    environment: "sandbox" as const,
  };
  const account = await registerPaymentAccount(db, orgId, {
    paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true,
  });
  const child = await registerMerchantAccount(db, orgId, {
    providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "USD",
  });
  await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakeBraintree(credentials.merchantAccountId, "USD");
  const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
  const settings = { ...settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree" }), braintree: credentials };
  const deps = { ...checkoutDepsFor({}, settings, paymentsFromSettings(settings, {}, [gateway])), paymentsShop: orgId };
  const app = testApp(db, deps);

  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "buyer@example.org",
    { country: "United States", province: "New York", address1: "1 Main St", city: "New York", zip: "10001", lastName: "Buyer" });
  const path = `/checkouts/cn/${cart.token}`;
  const initialRes = await app.request(`${path}?key=${cart.key}`);
  const initialHtml = await initialRes.text();
  assert.equal(initialRes.status, 200, initialHtml.slice(0, 400));
  const attr = (html: string, name: string) => new RegExp(`data-${name}="([^"]+)"`).exec(html)![1];
  const sessionId = attr(initialHtml, "session-id");
  const revision = attr(initialHtml, "revision");
  const { handle } = JSON.parse(attr(initialHtml, "provider-config").replaceAll("&quot;", '"')) as { handle: string };

  // Apply partial gift-card tender on the manual-capture checkout row.
  const [row] = await db.select().from(checkouts).where(eq(checkouts.providerSessionId, sessionId));
  assert.ok(row?.totalMinor && row.totalMinor > 1000n);
  const giftCardMinor = 1000n;
  await db.update(checkouts).set({ giftCardMinor }).where(eq(checkouts.id, row.id));
  const expectedAmount = fromMinor(subtractMinor(row.totalMinor, giftCardMinor), "USD");

  // Resuming renders client.amount = totalMinor - giftCardMinor (never full totalMinor).
  const resumed = await resumeBraintree(db, deps, cart.token, cart.key, handle);
  assert.equal(resumed.client.amount, expectedAmount);

  // Grant returns venmo.totalAmount = totalMinor - giftCardMinor.
  const grantRes = await app.request(`${path}/grant`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify({ key: cart.key, sessionId, revision }),
  });
  const grantText = await grantRes.text();
  assert.equal(grantRes.status, 200, grantText);
  const grantData = JSON.parse(grantText) as { venmo?: { totalAmount?: string } };
  assert.equal(grantData.venmo?.totalAmount, expectedAmount);
  assert.equal(venmoClientOptions({ currency: "USD", totalMinor: row.totalMinor, giftCardMinor }, false).totalAmount, expectedAmount);
});
