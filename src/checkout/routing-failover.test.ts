import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, paymentAttempts, paymentRoutingFallbacks, paymentRoutingRules, shops } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { drainProviderEvents } from "../ops/provider-replay-worker.ts";
import { withExperimentalEnv } from "../payments/experimental.ts";
import { registerMerchantAccount, registerPaymentAccount, retirePaymentAccount } from "../payments/accounts.ts";
import { adyenGateway } from "../payments/adyen-adapter.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { FakeAdyen } from "../payments/fake-adyen.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { FakePayPal } from "../payments/fake-paypal.ts";
import { createPayPalGateway } from "../payments/paypal-adapter.ts";
import { PayPalClient } from "../payments/paypal-client.ts";
import { paymentGatewayRegistry } from "../shop/payments.ts";
import { confirmBraintree } from "./braintree.ts";
import { createSession } from "./core.ts";
import { observeSession, routingHealth } from "./routing.ts";
import { PAID_CART_MESSAGE } from "./start.ts";
import { FakeStripe, fakeDeps, newCart, seedShop, testApp, testDatabase } from "./test-support.ts";

async function fixture(t: TestContext, primary: "braintree" | "adyen", action: "skip_to_next" | "refuse" = "skip_to_next", paymentMethodFamily?: string) {
  const { db, drop } = await testDatabase("routing");
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const adyen = await new FakeAdyen().start();
  t.after(() => adyen.stop());
  const bt = new FakeBraintree("test", "CAD");
  async function bind(paymentProvider: "braintree" | "adyen", externalRef: string) {
    const account = await registerPaymentAccount(db, orgId, { paymentProvider, merchantRef: "test", live: false, accepting: true });
    const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef, currency: "CAD" });
    return { orgId, paymentProvider, accountId: account.id, merchantAccountId: merchant.id, live: false };
  }
  const a = await bind("adyen", adyen.merchantAccount);
  const b = await bind("braintree", bt.merchantAccountId);
  const config = { apiKey: adyen.apiKey, hmacKey: adyen.hmacKeyHex, clientKey: "test_CLIENTKEYZQ6abc", merchantAccount: adyen.merchantAccount, live: false };
  const ag = adyenGateway(db, a, { apiKey: config.apiKey, merchantAccount: config.merchantAccount, environment: "test" }, { testEndpoint: adyen.endpoint });
  const bg = braintreeGateway(db, b, { merchantId: "test", merchantAccountId: "test", environment: "sandbox",
    publicKey: "fake_public", privateKey: "fake_private" }, { gateway: bt });
  const deps = fakeDeps(new FakeStripe(), {
    braintreePrimary: true, braintreeLive: false, adyen: () => config, paymentsShop: orgId,
    registry: id => paymentGatewayRegistry(id, [ag, bg]),
  });
  await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: b.accountId }).where(eq(shops.orgId, orgId));
  const [target, fallback] = primary === "braintree" ? [b, a] : [a, b];
  const ruleId = randomUUID();
  await db.insert(paymentRoutingRules).values({
    id: ruleId, orgId, paymentProvider: primary, providerAccountId: target.accountId, merchantAccountId: target.merchantAccountId,
    priority: 1, currency: "CAD", paymentMethodFamily, channel: "checkout", shippingCountry: "CA", minTotalMinor: 1n, name: "Canada", createdBy: "test", onInactiveTarget: action,
  });
  await db.insert(paymentRoutingFallbacks).values({
    orgId, ruleId, position: 1, paymentProvider: fallback.paymentProvider, providerAccountId: fallback.accountId, merchantAccountId: fallback.merchantAccountId,
  });
  const delivery = { address1: "1 Main St", city: "Toronto", province: "ON", country: "CA", zip: "M5V 1A1" };
  const createCart = () => newCart(shop, [{ variant: shop.B, quantity: 2 }], [], "buyer@example.com", delivery);
  const cart = await createCart();
  const start = (input = cart) => withOrg(orgId, () => createSession(db, deps, input));
  const saved = async () => (await db.select().from(checkouts).where(eq(checkouts.cartId, cart.id)))[0];
  return { db, deps, orgId, target, fallback, bt, bg, adyen, start, saved, ruleId, createCart };
}

test("non-Stripe primaries refuse an earlier paid Stripe session even in the completing browser", async t => {
  const { db, drop } = await testDatabase("routingpaid");
  t.after(drop);
  const shop = await seedShop(db);
  const stripe = new FakeStripe();
  const deps = fakeDeps(stripe, { paymentsShop: shop.orgId });
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
  const started = await withOrg(shop.orgId, () => createSession(db, deps, cart));
  assert.equal(started.kind, "payment");
  stripe.complete(started.sessionId);
  const input = { ...cart, browserCompleted: () => true };
  const reopen = (overrides: Partial<typeof deps>) => withOrg(shop.orgId, () => createSession(db, { ...deps, ...overrides }, input));
  const refusal = { kind: "refused", reason: "cart_completed", message: PAID_CART_MESSAGE };
  assert.deepEqual(await reopen({}), { kind: "paid", sessionId: started.sessionId });
  assert.deepEqual(await reopen({ braintreePrimary: true, braintreeLive: false }), { ...refusal, orgId: shop.orgId });
  assert.deepEqual(await reopen({
    adyenPrimary: true, adyen: () => ({ merchantAccount: "test", clientKey: "test_client", apiKey: "test", hmacKey: "test", live: false }),
  }), { ...refusal, orgId: shop.orgId });
  assert.deepEqual(await reopen({
    hostedCardPrimary: "nmi", hostedCard: { provider: "nmi", live: false, tokenizationKey: "test" },
    registry: id => paymentGatewayRegistry(id, []),
  }), { ...refusal, orgId: shop.orgId });
});

test("an open Braintree circuit binds Adyen before the first call and signed refusals count once", async t => {
  const w = await fixture(t, "braintree");
  for (let i = 0; i < 5; i++) routingHealth.recordOutcome(w.orgId, w.target.merchantAccountId, "provider_failure", Date.now());
  const result = await w.start();
  assert.equal(result.kind, "payment");
  assert.equal(result.client?.provider, "adyen");
  const saved = await w.saved();
  assert.equal(saved.merchantAccountId, w.fallback.merchantAccountId);
  assert.equal(saved.providerAccountId, w.fallback.accountId);
  assert.equal(saved.paymentProvider, "adyen");
  assert.equal(w.bt.clientTokenRequests.length, 0);
  const session = w.adyen.sessions.get(result.sessionId)!;
  const item = w.adyen.notification({ eventCode: "AUTHORISATION", success: false, pspReference: "P123456789",
    merchantReference: session.reference, amount: session.amount, additionalData: { checkoutSessionId: session.id, refusalReasonCode: "12" } });
  const app = testApp(w.db, w.deps);
  const expEnv = { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
  for (let i = 0; i < 2; i++) {
    const response = await withExperimentalEnv(expEnv, () => app.request(`/webhooks/payments/adyen/${w.orgId}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: w.adyen.batch([item]),
    }));
    assert.equal(response.status, 200);
    await drainProviderEvents(w.db, w.deps, w.orgId, undefined, undefined, undefined, expEnv);
  }
  const attempts = await w.db.select().from(paymentAttempts);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].merchantAccountId, saved.merchantAccountId);
  assert.equal(attempts[0].declineCode, "12");
});

for (const action of ["refuse", "skip_to_next"] as const) {
  test(`retired primary logs its inactive policy and honors ${action}`, async t => {
    const w = await fixture(t, "adyen", action);
    await retirePaymentAccount(w.db, w.orgId, w.target.accountId);
    const logs: string[] = [];
    t.after(setLogSink(line => logs.push(line)));
    const result = await w.start();
    const event = logs.map(line => JSON.parse(line)).find(row => row.event === "payments.routing.inactive_target");
    assert.equal(event.ruleId, w.ruleId);
    assert.equal(event.merchantAccountId, w.target.merchantAccountId);
    assert.equal(event.action, action);
    assert.equal(event.reason, "retired");
    if (action === "refuse") {
      assert.equal(result.kind, "refused");
      assert.equal(result.reason, "unavailable");
      assert.equal(await w.saved(), undefined);
    } else {
      assert.equal(result.kind, "payment");
      assert.equal(result.client?.provider, "braintree");
      w.bt.declineNext = true;
      const saved = await w.saved();
      assert.equal(await confirmBraintree(w.db, w.bg, saved, "buyer@example.com", w.bt.nonce()), "refused");
      const [attempt] = await w.db.select().from(paymentAttempts);
      assert.equal(attempt.providerPaymentId, [...w.bt.transactions.keys()][0]);
      assert.equal(attempt.merchantAccountId, saved.merchantAccountId);
      assert.equal(attempt.status, "failed");
    }
    assert.equal(w.adyen.sessions.size, 0);
  });
}

test("unknown Adyen session outcome refuses without dispatching to Braintree", async t => {
  const w = await fixture(t, "adyen");
  for (let i = 0; i < 10; i++) {
    await observeSession(w.target, randomUUID(), async () => ({ kind: "decline", code: "funds", final: false } as const), error => error);
  }
  for (let i = 0; i < 5; i++) {
    w.adyen.faults.push({ path: /sessions$/, fault: { malformed: true } });
    const result = await w.start(i === 0 ? undefined : await w.createCart());
    assert.equal(result.kind, "refused");
    assert.equal(w.adyen.requests.length, i + 1);
  }
  assert.equal((await w.saved()).merchantAccountId, w.target.merchantAccountId);
  assert.equal(w.bt.clientTokenRequests.length, 0);
  assert.equal(w.bt.sales.length, 0);
  assert.equal(routingHealth.peekEligible(w.orgId, w.target.merchantAccountId, Date.now()), false);
  const next = await w.start(await w.createCart());
  assert.equal(next.kind, "payment");
  assert.equal(next.client?.provider, "braintree");
  assert.equal(w.adyen.requests.length, 5);
});

test("a method-specific rule cannot match before the shopper chooses a method", async t => {
  const w = await fixture(t, "adyen", "refuse", "card");
  const result = await w.start();
  assert.equal(result.kind, "payment");
  assert.equal(result.client?.provider, "braintree");
  assert.equal((await w.saved()).merchantAccountId, w.fallback.merchantAccountId);
  assert.equal(w.adyen.requests.length, 0);
});

for (const primary of ["braintree", "paypal"] as const) {
  test(`wallet_return dispatches by checkout paymentProvider when Smart Routing chooses the non-primary wallet (${primary} primary)`, async t => {
    const { db, drop } = await testDatabase("routingwallet");
    t.after(drop);
    const shop = await seedShop(db);
    const { orgId } = shop;
    const bt = new FakeBraintree("bt_cad", "CAD");
    const pp = new FakePayPal();
    const btAccount = await registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: "bt_m", live: false, accepting: true });
    const btChild = await registerMerchantAccount(db, orgId, { providerAccountId: btAccount.id, externalRef: bt.merchantAccountId, currency: "CAD" });
    const ppAccount = await registerPaymentAccount(db, orgId, { paymentProvider: "paypal", merchantRef: "PP_MERCHANT", live: false, accepting: true });
    const ppChild = await registerMerchantAccount(db, orgId, { providerAccountId: ppAccount.id, externalRef: "PP_MERCHANT", currency: "CAD" });
    const btRoute = { orgId, paymentProvider: "braintree" as const, accountId: btAccount.id, merchantAccountId: btChild.id, live: false };
    const ppRoute = { orgId, paymentProvider: "paypal" as const, accountId: ppAccount.id, merchantAccountId: ppChild.id, live: false };
    const bg = braintreeGateway(db, btRoute, {
      merchantId: "bt_m", merchantAccountId: bt.merchantAccountId, environment: "sandbox", publicKey: "fake_pub", privateKey: "fake_priv",
    }, { gateway: bt });
    const pg = createPayPalGateway(ppRoute, new PayPalClient({
      clientId: "platform", merchantId: "PP_MERCHANT", bnCode: "BN", clientSecret: "test-only", fetch: pp.fetch,
    }));
    const routed = primary === "braintree" ? ppRoute : btRoute;
    const defaultAccountId = primary === "braintree" ? btAccount.id : ppAccount.id;
    await db.update(shops).set({ defaultPaymentProvider: primary, defaultPaymentAccountId: defaultAccountId }).where(eq(shops.orgId, orgId));
    await db.insert(paymentRoutingRules).values({
      id: randomUUID(), orgId, paymentProvider: routed.paymentProvider, providerAccountId: routed.accountId, merchantAccountId: routed.merchantAccountId,
      priority: 1, currency: "CAD", channel: "checkout", shippingCountry: "CA", minTotalMinor: 1n, name: "Route wallet", createdBy: "test", onInactiveTarget: "refuse",
    });
    const deps = fakeDeps(new FakeStripe(), {
      paymentsShop: orgId,
      ...(primary === "braintree" ? { braintreePrimary: true, braintreeLive: false } : { paypalPrimary: true }),
      braintreeLive: false,
      paypal: { accountId: ppAccount.id, clientId: "platform", merchantId: "PP_MERCHANT", live: false },
      registry: id => paymentGatewayRegistry(id, [bg, pg]),
    });
    const delivery = { address1: "1 Main St", city: "Toronto", province: "ON", country: "CA", zip: "M5V 1A1" };
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 2 }], [], "buyer@example.com", delivery);
    const started = await withOrg(orgId, () => createSession(db, deps, cart));
    assert.equal(started.kind, "payment");
    assert.equal(started.client?.provider, routed.paymentProvider);
    const handle = started.client?.handle;
    assert.ok(handle);
    const ppOrdersBefore = pp.orders.size;
    const btTokensBefore = bt.clientTokenRequests.length;

    const resumed = await withOrg(orgId, () => createSession(db, deps, { ...cart, walletReturn: handle }));
    assert.equal(resumed.kind, "payment");
    assert.equal(resumed.client?.provider, routed.paymentProvider);
    assert.equal(resumed.sessionId, started.sessionId);
    assert.equal(pp.orders.size, ppOrdersBefore, "resume must reuse the existing PayPal session");
    assert.equal(bt.clientTokenRequests.length, btTokensBefore, "resume must not create a new Braintree session");

    const invalid = await withOrg(orgId, () => createSession(db, deps, { ...cart, walletReturn: "nonexistent-handle" }));
    assert.equal(invalid.kind, "refused");
    assert.equal(invalid.reason, "payments_unavailable");
  });
}
