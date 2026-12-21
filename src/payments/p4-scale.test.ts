import "./p4-finance.ts";
import "./p4-mit.ts";
import "./p4-replay.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { prepareCheckout } from "../checkout/start.ts";
import { TaxReconciliationError } from "../checkout/stripe.ts";
import { commitSale } from "../checkout/tax-sale.ts";
import { beginCheckout, deliver, fakeDeps, FakeStripe, newCart, seedShop, sessionObject, stripeEvent, testApp } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { orders } from "../db/schema.ts";
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import { noneTaxProvider } from "../tax/port.ts";
import { goLiveSwitchAccount, registerMerchantAccount, registerPaymentAccount, registerTaxAccount, retirePaymentAccount, unretirePaymentAccount } from "./accounts.ts";
import { resetPaymentRoutesForTest, stripeConnection } from "./events.ts";

test("checkout reads one route and webhook reads share a tenant transaction, including after account rotation", async t => {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "p4route");
  const shop = await seedShop(admin.db, { stockA: 4 });
  const { orgId } = shop;
  const saved = await registerBillingRoute(admin.db, orgId);
  const stripe = new FakeStripe();
  const deps = fakeDeps(stripe);
  const app = testApp(db, deps);
  await withOrg(orgId, async () => {
    const lines = [{ variant: shop.A, quantity: 1 }];
    const cart = await newCart(shop, lines);
    const send = t.mock.method(pg.Client.prototype, "query");
    const statements = () => send.mock.calls.map(call => {
      const q = call.arguments[0] as unknown as string | { text: string };
      return typeof q === "string" ? q : q.text;
    });
    const joins = () => statements().filter(s => s.includes("cm__payment_merchant_accounts")).length;
    assert.equal((await prepareCheckout(db, deps, cart.token, cart.key)).kind, "created");
    assert.equal(joins(), 1);
    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, lines);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, sessionId, orgId, amountTotal: Number(checkout.totalMinor),
    }));
    resetPaymentRoutesForTest();
    send.mock.resetCalls();
    const response = await deliver(app, orgId, event);
    assert.equal(response.status, 200);
    const reads = statements();
    const begin = reads.findIndex(s => /^begin read only/i.test(s));
    assert.ok(begin >= 0);
    assert.match(reads[begin + 1], /cm__provider_events|cm__checkouts/);
    assert.match(reads[begin + 2], /cm__provider_events|cm__checkouts/);
    assert.match(reads[begin + 3], /cm__payment_merchant_accounts/);
    assert.match(reads[begin + 4], /^commit/i);
    send.mock.resetCalls();
    const historical = () => stripeConnection(db, orgId, false, saved);
    assert.equal((await historical())?.accountId, saved.providerAccountId);
    assert.equal(joins(), 0);
    await retirePaymentAccount(db, orgId, saved.providerAccountId);
    assert.equal((await historical())?.accountId, saved.providerAccountId);
    assert.equal(joins(), 1);
    await assert.rejects(stripeConnection(db, orgId, false), /unavailable/);
    await unretirePaymentAccount(db, orgId, saved.providerAccountId);
    send.mock.resetCalls();
    await historical();
    assert.equal(joins(), 1);
    await assert.rejects(stripeConnection(db, orgId, true, saved), /unavailable/);
    const live = await registerPaymentAccount(db, orgId, { paymentProvider: "stripe", merchantRef: "acct_rotation", live: true });
    send.mock.resetCalls();
    await historical();
    assert.equal(joins(), 1);
    await registerMerchantAccount(db, orgId, { providerAccountId: live.id, externalRef: live.merchantRef });
    send.mock.resetCalls();
    await historical();
    assert.equal(joins(), 1);
    await goLiveSwitchAccount(db, orgId, {
      liveAccountId: live.id, merchantRef: live.merchantRef,
    }, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" });
    send.mock.resetCalls();
    assert.equal((await historical())?.accountId, saved.providerAccountId);
    assert.equal(joins(), 1);
    assert.equal((await stripeConnection(db, orgId, true))?.accountId, live.id);
    await assert.rejects(stripeConnection(db, orgId, false), /unavailable/);
  });
});

test("REST tax recovery flags a changed request and an erased address without resending", async t => {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "p4tax");
  const shop = await seedShop(admin.db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe));
  await withOrg(orgId, async () => {
    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, sessionId, orgId, amountTotal: Number(checkout.totalMinor),
    }));
    assert.equal((await deliver(app, orgId, event)).status, 200);
    const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
    const account = await registerTaxAccount(db, orgId, { taxProvider: "avalara", accountRef: "test" });
    let calls = 0;
    const recover = () => commitSale({ ...noneTaxProvider, id: "avalara", async commitSaleTax() {
      calls++;
      throw new Error("simulated response loss");
    } }, { db, orgId, taxProvider: "avalara", taxAccountId: account.id }, order.id, "calc", checkout.id, order.currency, order.taxMinor);
    await assert.rejects(recover(), /simulated response loss/);
    assert.ok(order.shippingAddress);
    await db.update(orders).set({ shippingAddress: { ...order.shippingAddress, countryCode: "US" } }).where(eq(orders.id, order.id));
    await assert.rejects(recover(), TaxReconciliationError);
    await db.update(orders).set({ shippingAddress: null, billingAddress: null }).where(eq(orders.id, order.id));
    await assert.rejects(recover(), TaxReconciliationError);
    assert.equal(calls, 1);
  });
});

test("grant checks reject malformed proofs before checkout lookup", async t => {
  const { app: { db } } = await restrictedTestDatabase(t, "p4proof");
  const app = testApp(db, fakeDeps(new FakeStripe()));
  const post = (key: string, h?: string) => app.request("/checkouts/cn/token/grant", {
    method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify({ key, h, sessionId: "cs_test" }),
  });
  assert.equal((await post("x".repeat(255))).status, 404);
  assert.equal((await post("x".repeat(256))).status, 400);
  assert.equal((await post("")).status, 400);
  assert.equal((await post("", "a".repeat(64))).status, 400);
});
