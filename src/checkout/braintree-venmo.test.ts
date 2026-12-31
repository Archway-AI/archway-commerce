import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { providerOperations, shops, variants } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { venmoClientOptions } from "./braintree.ts";
import { checkoutDepsFor } from "./config.ts";
import { newCart, seedShop, testApp, testDatabase } from "./test-support.ts";

test("Venmo purchase context: vaulting decides usage, USD totals only, profile id only when configured", () => {
  const payment: Parameters<typeof venmoClientOptions>[0] = { currency: "USD", totalMinor: 1234n };
  assert.deepEqual(venmoClientOptions(payment, false), { usage: "single_use", totalAmount: "12.34" });
  assert.deepEqual(venmoClientOptions(payment, true, "1953896702662410263"),
    { usage: "multi_use", totalAmount: "12.34", profileId: "1953896702662410263" });
  assert.deepEqual(venmoClientOptions({ ...payment, totalMinor: 100_000n }, false), { usage: "single_use", totalAmount: "1000.00" });
  for (const other of [{ currency: "CAD" }, { totalMinor: 0n }, { totalMinor: -5n }, { totalMinor: null }]) {
    assert.deepEqual(venmoClientOptions({ ...payment, ...other }, false), { usage: "single_use" });
  }
  assert.deepEqual(venmoClientOptions(payment, false, ""), { usage: "single_use", totalAmount: "12.34" });
  assert.deepEqual(
    venmoClientOptions({ currency: "USD", totalMinor: 2500n, giftCardMinor: 1000n }, false),
    { usage: "single_use", totalAmount: "15.00" },
  );
  assert.deepEqual(
    venmoClientOptions({ currency: "USD", totalMinor: 1000n, giftCardMinor: 1000n }, false),
    { usage: "single_use" },
  );
});

class ElementStub {
  hidden = false;
  disabled = false;
  textContent = "";
  className = "";
  type = "";
  attributes: Record<string, string> = {};
  children: ElementStub[] = [];
  click?: () => Promise<void>;
  addEventListener(event: string, handler: () => Promise<void>) { if (event === "click") this.click = handler; }
  append(...children: ElementStub[]) { this.children.push(...children); }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  replaceChildren() { this.children = []; }
}

const deviceData = JSON.stringify({ correlation_id: "venmo-test-only" });
type Grant = { usage?: string; totalAmount?: string; profileId?: string } | undefined;
type Failure = "script" | "init" | undefined;

async function venmoBrowser(t: TestContext, opts: {
  methods?: string[]; grant?: Grant; failure?: Failure; username?: unknown;
  collector?: () => Promise<{ deviceData: string; teardown(): void }>;
} = {}) {
  const { createAdapter } = await import(new URL("./assets/providers/braintree.js", import.meta.url).href);
  const express = new ElementStub();
  let submitted = 0;
  const form = { elements: {}, requestSubmit() { submitted++; } };
  const elements = { "#checkout-form": form, "#payment-element": new ElementStub(), "#express-element": express, "#pay": new ElementStub() };
  const root = {
    querySelector: (key: keyof typeof elements) => elements[key],
    dataset: { sessionId: "bt_test", revision: "v1", cspNonce: "test-nonce", amount: "12.34", currency: "USD", providerConfig: JSON.stringify({
      provider: "braintree", handle: "handle", grantPath: "/checkouts/cn/cart/grant", methods: opts.methods ?? ["card", "venmo"],
    }) },
  };
  const loaded: string[] = [], posts: Record<string, unknown>[] = [], venmoOptions: object[] = [];
  const client = { teardown() {} };
  const sdk = {
    client: { create: () => client },
    hostedFields: { create: () => ({ tokenize: () => ({ nonce: "hosted" }) }) },
    dataCollector: { create(options: object) {
      assert.deepEqual(options, { client, paypal: true });
      if (opts.failure === "init") throw new Error("collector init");
      return opts.collector?.() ?? { teardown() {}, deviceData };
    } },
    venmo: { create(options: object) {
      venmoOptions.push(options);
      return {
        teardown() {}, isBrowserSupported: () => true, hasTokenizationResult: () => false,
        tokenize: async () => ({ nonce: "venmo-nonce", details: { username: opts.username } }),
      };
    } },
  };
  const replaced = { location: { search: "?key=test", href: "https://shop.example/checkouts/cn/cart?key=test" }, history: { replaceState() {} },
    window: { braintree: sdk }, document: { createElement: () => new ElementStub() } };
  Object.assign(globalThis, replaced);
  t.after(() => { for (const key of Object.keys(replaced)) Reflect.deleteProperty(globalThis, key); });
  const request = async (path: string, init: RequestInit) => {
    if (path.endsWith("/grant")) {
      return Response.json({ provider: "braintree", revision: "v1", merchantAccountId: "account", clientToken: "grant",
        ...(opts.grant ? { venmo: opts.grant } : {}) });
    }
    assert.equal(path, "/checkouts/cn/cart/confirm");
    posts.push(JSON.parse(String(init.body)));
    return Response.json({ state: "pending" });
  };
  const loader = async (name: string) => {
    loaded.push(name);
    if (opts.failure === "script" && name === "dataCollector") throw new Error("blocked");
  };
  const adapter = createAdapter({ root, loader, request, hooks: {} });
  await adapter.ready();
  await adapter.mount();
  await adapter.updateEmail("buyer@example.com");
  const button = express.children.find(c => c.textContent === "Pay with Venmo")!;
  const pay = async () => { await button.click!(); return adapter.confirm(); };
  return { adapter, loaded, posts, venmoOptions, express, pay, submitted: () => submitted };
}

test("Venmo without Fastlane loads the data collector and sends usage, purchase context and profile id to the SDK", async t => {
  const grant = { usage: "single_use", totalAmount: "12.34", profileId: "1953896702662410263" };
  const { loaded, venmoOptions, posts, pay, adapter, submitted } = await venmoBrowser(t, { grant, username: "@venmo-joe" });
  assert.deepEqual(loaded, ["client", "card", "venmo", "dataCollector"]);
  assert.equal(venmoOptions.length, 1);
  const { client, ...rest } = venmoOptions[0] as { client: object };
  assert.ok(client);
  assert.deepEqual(rest, {
    allowDesktop: true, mobileWebFallBack: true, paymentMethodUsage: "single_use", totalAmount: "12.34", profileId: "1953896702662410263",
  });
  await pay();
  assert.equal(submitted(), 1);
  assert.deepEqual(posts[0], { key: "test", sessionId: "bt_test", revision: "v1", nonce: "venmo-nonce", email: "buyer@example.com", deviceData, method: "venmo" });
  await adapter.confirm();
  assert.deepEqual({ ...posts[1], key: undefined }, { key: undefined, sessionId: "bt_test", revision: "v1", nonce: "hosted", email: "buyer@example.com", deviceData });
});

test("Venmo usage follows the grant: multi_use when the checkout vaults; unknown or malformed grants fall back to single_use", async t => {
  const multi = await venmoBrowser(t, { grant: { usage: "multi_use" } });
  assert.deepEqual({ ...multi.venmoOptions[0], client: undefined }, { client: undefined, allowDesktop: true, mobileWebFallBack: true, paymentMethodUsage: "multi_use" });
  for (const grant of [undefined, { usage: "forever", totalAmount: "12.3", profileId: "bad id" }, { totalAmount: "<b>1</b>", profileId: "x".repeat(65) }]) {
    const fallback = await venmoBrowser(t, { grant });
    assert.deepEqual({ ...fallback.venmoOptions[0], client: undefined }, { client: undefined, allowDesktop: true, mobileWebFallBack: true, paymentMethodUsage: "single_use" });
  }
});

test("The Venmo username shows by textContent only, never markup, and never reaches a log or the server", async t => {
  const shown = await venmoBrowser(t, { username: "@venmo-joe" });
  await shown.pay();
  const label = shown.express.children.find(c => c.textContent.startsWith("Venmo ("));
  assert.equal(label?.textContent, "Venmo (@venmo-joe)");
  assert.ok(!("innerHTML" in label!));
  assert.ok(!JSON.stringify(shown.posts).includes("venmo-joe"));
  const source = await readFile(new URL("./assets/providers/braintree.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /console\.|innerHTML|insertAdjacentHTML|outerHTML/);
  for (const username of ["<img src=x onerror=alert(1)>", "&lt;b&gt;", "", "   ", 42, null, "a\u0000b", "x".repeat(65)]) {
    const hidden = await venmoBrowser(t, { username });
    await hidden.pay();
    assert.ok(!hidden.express.children.some(c => c.textContent.startsWith("Venmo (")), String(username));
    assert.equal(hidden.posts[0].nonce, "venmo-nonce");
  }
});

test("Venmo-only checkout mounts after five seconds without device data and releases a late collector", { timeout: 2_000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<{ deviceData: string; teardown(): void }>();
  const mounting = venmoBrowser(t, {
    methods: ["venmo"],
    collector() { started.resolve(); return pending.promise; },
  });
  await started.promise;
  t.mock.timers.tick(5_000);
  const { posts, pay } = await mounting;
  const teardown = t.mock.fn();
  pending.resolve({ deviceData, teardown });
  await pay();
  assert.equal(teardown.mock.callCount(), 1);
  assert.equal(posts[0].nonce, "venmo-nonce");
  assert.ok(!("deviceData" in posts[0]));
});

for (const failure of ["script", "init"] as const) {
  test(`Venmo checkout continues without device data when the data collector ${failure} fails`, async t => {
    const { posts, pay, adapter } = await venmoBrowser(t, { failure, username: "joe" });
    await pay();
    assert.equal(posts[0].nonce, "venmo-nonce");
    assert.equal(posts[0].method, "venmo");
    assert.ok(!("deviceData" in posts[0]));
    await adapter.confirm();
    assert.ok(!("deviceData" in posts[1]));
  });
}

test("Card-only checkouts without Fastlane still never load the data collector", async t => {
  const { createAdapter } = await import(new URL("./assets/providers/braintree.js", import.meta.url).href);
  const loaded: string[] = [];
  const root = { querySelector: () => new ElementStub(), dataset: { sessionId: "s", revision: "v1", providerConfig: JSON.stringify({
    provider: "braintree", handle: "h", grantPath: "/checkouts/cn/cart/grant", methods: ["card"] }) } };
  Object.assign(globalThis, { location: { search: "?key=k" } });
  t.after(() => Reflect.deleteProperty(globalThis, "location"));
  await createAdapter({ root, loader: async (name: string) => { loaded.push(name); }, request: fetch }).ready();
  assert.deepEqual(loaded, ["client", "card"]);
});

test("Venmo grants carry purchase context, and only Venmo confirmations carry the configured profile id", async t => {
  const { db, drop } = await testDatabase("btvenmo");
  t.after(drop);
  const seeded = await seedShop(db);
  const { orgId } = seeded;
  await db.update(shops).set({ currency: "USD", country: "US" }).where(eq(shops.orgId, orgId));
  await db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, orgId));
  const shop = { ...seeded, ctx: { ...seeded.ctx, country: "US" } };
  const credentials = { merchantId: "fake_merchant", merchantAccountId: "fake_usd", privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const };
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true });
  const child = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "USD" });
  await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const profileId = "1953896702662410263";
  const fake = new FakeBraintree(credentials.merchantAccountId, "USD");
  fake.requireVenmoProfileId = profileId;
  const gateway = braintreeGateway(db, route, { ...credentials, venmoProfileId: profileId }, { gateway: fake });
  const settings = settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree", BRAINTREE_VENMO_PROFILE_ID: profileId });
  const configured = { ...settings, braintree: { ...settings.braintree, ...credentials } };
  const app = testApp(db, { ...checkoutDepsFor({}, configured, paymentsFromSettings(configured, {}, [gateway])), paymentsShop: orgId });
  const open = async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "buyer@example.org",
      { country: "United States", province: "Mississippi", address1: "12 Pine", city: "Jackson", zip: "39201", lastName: "Buyer" });
    const path = `/checkouts/cn/${cart.token}`;
    const response = await app.request(path + "?key=" + cart.key);
    const page = await response.text();
    assert.equal(response.status, 200, page.slice(0, 800));
    const attr = (name: string) => new RegExp(`data-${name}="([^"]+)"`).exec(page)![1];
    const config = JSON.parse(attr("provider-config").replaceAll("&quot;", '"'));
    const request = (action: string, extra = {}) => new Request("http://localhost" + path + "/" + action, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ key: cart.key, sessionId: attr("session-id"), revision: attr("revision"), ...extra }),
    });
    return { request, config, amount: attr("amount") };
  };
  const venmo = await open();
  assert.deepEqual(venmo.config.methods, ["card", "paypal", "venmo"]);
  const grant = await (await app.request(venmo.request("grant"))).json() as { venmo: object };
  assert.deepEqual(grant.venmo, { usage: "single_use", totalAmount: venmo.amount, profileId });
  for (const method of ["paypal", "card", "", 1, null]) {
    const refused = await app.request(venmo.request("confirm", { nonce: fake.nonce("venmo"), email: "buyer@example.org", method }));
    assert.equal(refused.status, 400, String(method));
  }
  assert.equal(fake.sales.length, 0);
  const ok = await app.request(venmo.request("confirm", { nonce: fake.nonce("venmo"), email: "buyer@example.org", method: "venmo", deviceData }));
  assert.equal(ok.status, 200);
  assert.deepEqual(fake.sales[0].options.venmo, { profileId });
  assert.equal(fake.sales[0].deviceData, deviceData);
  const card = await open();
  assert.equal((await app.request(card.request("confirm", { nonce: fake.nonce("card"), email: "buyer@example.org" }))).status, 200);
  assert.equal(fake.sales[1].options.venmo, undefined);
  assert.equal([...fake.transactions.values()].filter(tx => tx.status === "submitted_for_settlement").length, 2);
  const records = JSON.stringify(await db.select().from(providerOperations));
  assert.ok(!records.includes("venmo-test-only"));
});
