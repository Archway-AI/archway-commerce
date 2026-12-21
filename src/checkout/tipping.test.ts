import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { eq } from "drizzle-orm";
import { orderStatusRoutes } from "../customer/status.ts";
import { customerDepsFromEnv } from "../customer/config.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, orders, shops, shopSettingsRows } from "../db/schema.ts";
import { append, derive, newOrder } from "../money/ledger.ts";
import { invoiceHtml, invoicesOf } from "../orders/invoice.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { settleDirectRefund } from "../payments/braintree-settlement.ts";
import { checkInvariants } from "./invariants.ts";
import { applyRefund, ensureOrder } from "./orders.ts";
import { createSession } from "./core.ts";
import { paymentGatewayRegistry } from "../shop/payments.ts";
import { adyenGateway } from "../payments/adyen-adapter.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { authorizeNetGateway } from "../payments/authorizenet-adapter.ts";
import { nmiGateway } from "../payments/nmi-adapter.ts";
import { createPayPalGateway } from "../payments/paypal-adapter.ts";
import { PayPalClient } from "../payments/paypal-client.ts";
import { FakePayPal } from "../payments/fake-paypal.ts";
import { FakeAdyen } from "../payments/fake-adyen.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { FakeNmi } from "../payments/fake-nmi.ts";
import { FakeAuthorizeNet } from "../payments/fake-authorizenet.ts";
import type { PaymentGatewayPort, Route } from "../payments/port.ts";
import { fakeDeps, FakeStripe, newCart, seedShop, testApp, testDatabase } from "./test-support.ts";
import { calculateTip } from "./tip.ts";

const settings = { tippingEnabled: true, tippingCustomEnabled: true, tippingPresets: [500, 1000], tippingMaxBps: 5000 };

test("V-W5-TIP1 validates a single selection and rounds discounted merchandise half up", () => {
  for (const tip of [0, { minor: "0" }, { bps: 0 }, undefined]) assert.equal(calculateTip(undefined, 10000n, tip), 0n);
  for (const tip of [{ bps: 500 }, { minor: 1 }]) assert.throws(() => calculateTip({ ...settings, tippingEnabled: false }, 10000n, tip));
  for (const tip of [null, { bps: 1 }, { bps: 5001 }, { minor: -1 }, { minor: 5001 }, { minor: 1.5 },
    { minor: "1e3" }, { bps: 500, minor: 20 }, { totalMinor: 1000 }]) assert.throws(() => calculateTip(settings, 10000n, tip));
  assert.throws(() => calculateTip({ ...settings, tippingCustomEnabled: false }, 10000n, { minor: 1 }));
  assert.equal(calculateTip(settings, 10005n, { bps: 1000 }), 1001n);
  assert.equal(calculateTip(settings, 10000n, { minor: "5000" }), 5000n);
});

test("tip form replaces the session and ignores forged totals and tax", async t => {
  const { db, drop } = await testDatabase("tip_form");
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe, { paymentsShop: orgId, checkoutUi: "elements" }));
  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], ["FIVEOFF"]);
  const request = (body?: string) => withOrg(orgId, () => app.request(
    `http://archway.test/checkouts/cn/${cart.token}${body ? "/tip" : ""}?key=${cart.key}`,
    body ? { method: "POST", headers: { origin: "http://archway.test", "content-type": "application/json" }, body } : {}));
  assert.doesNotMatch(await (await request()).text(), /tip-form/);
  assert.equal((await request('{"tip":{"bps":1000}}')).status, 400);
  await db.insert(shopSettingsRows).values({ orgId, settings: { "checkout.tippingEnabled": "true", "checkout.tippingLabel": "<thanks>" } });
  const page = await request();
  assert.match(page.headers.get("content-security-policy") ?? "", /form-action 'self'/);
  const html = await page.text();
  assert.match(html, /tip-form/);
  assert.match(html, /&lt;thanks&gt;/);
  const before = stripe.sessions.size;
  const res = await request('{"tip":{"bps":1000},"totalMinor":1,"taxMinor":999}');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<dt>Tip<\/dt>/);
  assert.equal(stripe.sessions.size, before + 1);
  const params = [...stripe.sessions.values()].at(-1)!.params;
  assert.equal(params.discounts, undefined);
  assert.deepEqual(params.line_items?.map(item => item.price_data?.unit_amount), [1500, 150]);
  const [row] = await db.select().from(checkouts).where(eq(checkouts.status, "open"));
  assert.deepEqual([row.tipMinor, row.taxMinor, row.totalMinor], [150n, 0n, 2150n]);
});

test("hosted Stripe Tax checkout sends the shop tax behavior and non-taxable code on the Tip line", async t => {
  const { db, drop } = await testDatabase("tip_stripe_tax");
  t.after(drop);
  const shop = await seedShop(db, { stockA: 2 });
  const { orgId } = shop;
  await db.insert(shopSettingsRows).values({ orgId, settings: { "checkout.tippingEnabled": "true" } });
  for (const pricesIncludeTax of [false, true]) {
    await db.update(shops).set({ taxMode: "stripe_tax", pricesIncludeTax }).where(eq(shops.orgId, orgId));
    const stripe = new FakeStripe();
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], []);
    const deps = fakeDeps(stripe, { paymentsShop: orgId, checkoutUi: "hosted" });
    const result = await withOrg(orgId, () => createSession(db, deps, { ...cart, tip: { bps: 1000 } }));
    assert.equal(result.kind, "redirect");
    const [session] = stripe.sessions.values();
    assert.equal(session.params.automatic_tax?.enabled, true);
    const tip = session.params.line_items?.find(item => item.price_data?.product_data?.name === "Tip")?.price_data;
    assert.equal(tip?.tax_behavior, pricesIncludeTax ? "inclusive" : "exclusive");
    assert.equal(tip?.product_data?.tax_code, "txcd_00000000");
  }
});

for (const provider of ["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"] as const) {
  test(`V-W5-TIP1 ${provider} frozen route, sale, invoice, ledger and full refund`, async t => {
    const { db, pool, drop } = await testDatabase("tip_" + provider);
    t.after(drop);
    const shop = await seedShop(db, { stockA: 5 });
    const { orgId } = shop;
    await withOrg(orgId, async () => {
      const account = await registerPaymentAccount(db, orgId, { paymentProvider: provider, merchantRef: provider === "paypal" ? "MERCHANT12345" : "test", live: false, accepting: true });
      const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: provider === "adyen" ? "ArchwayTestEU" : account.merchantRef, currency: "CAD", isDefault: true });
      await db.update(shops).set({ defaultPaymentAccountId: account.id, defaultPaymentProvider: provider });
      await db.insert(shopSettingsRows).values({ orgId, settings: { "checkout.tippingEnabled": "true" } });
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 5 }], [], "buyer@example.com",
        { address1: "1 Test St", city: "Toronto", country: "CA", province: "ON", zip: "M5V 2T6" });
      const stripe = new FakeStripe();
      const deps = fakeDeps(stripe, { paymentsShop: orgId, stripeLivemode: false });
      const route: Route = { orgId, paymentProvider: provider, accountId: account.id, merchantAccountId: merchant.id, live: false };
      let gateway: PaymentGatewayPort | undefined;
      if (provider === "nmi") {
        deps.hostedCardPrimary = provider;
        deps.hostedCard = { provider, live: false, tokenizationKey: "public" };
        gateway = nmiGateway(db, route, { securityKey: "fixture", currency: "CAD", environment: "sandbox" },
          { fetch: new FakeNmi("fixture", "signing").fetch });
      } else if (provider === "authorizenet") {
        deps.hostedCardPrimary = provider;
        deps.hostedCard = { provider, live: false, apiLoginId: "test-login", clientKey: "public" };
        gateway = authorizeNetGateway(db, route, { apiLoginId: "test-login", transactionKey: "test-key", currency: "CAD", environment: "sandbox" },
          { fetch: new FakeAuthorizeNet().fetch });
      } else if (provider === "paypal") {
        deps.paypalPrimary = true;
        deps.paypal = { accountId: account.id, clientId: "platform", live: false };
        gateway = createPayPalGateway({ ...route, paymentProvider: provider }, new PayPalClient({ clientId: "platform", clientSecret: "test-only",
          merchantId: "MERCHANT12345", bnCode: "BN", fetch: new FakePayPal().fetch }));
      } else if (provider === "adyen") {
        const fake = await new FakeAdyen().start();
        t.after(() => fake.stop());
        deps.adyenPrimary = true;
        deps.adyen = () => ({ merchantAccount: fake.merchantAccount, clientKey: "test_CLIENTKEYZQ6abc",
          apiKey: fake.apiKey, hmacKey: fake.hmacKeyHex, live: false });
        gateway = adyenGateway(db, route, { apiKey: fake.apiKey, merchantAccount: fake.merchantAccount, environment: "test" },
          { testEndpoint: fake.endpoint });
      } else if (provider === "braintree") {
        deps.braintreePrimary = true;
        deps.braintreeLive = false;
        gateway = braintreeGateway(db, route, { merchantAccountId: merchant.externalRef, merchantId: account.merchantRef,
          privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" },
          { gateway: new FakeBraintree(merchant.externalRef, "CAD") });
      }
      const purchases: bigint[] = [];
      if (gateway) {
        const bound = gateway;
        const create = bound.createSession.bind(bound);
        deps.registry = id => paymentGatewayRegistry(id, [{ ...bound, createSession(purchase, options) {
          purchases.push(purchase.amount.minor);
          return create(purchase, options);
        } }]);
      }
      const result = await createSession(db, deps, { ...cart, tip: { bps: 1000 } });
      assert.equal(result.kind, "payment");
      const { checkout: c, sessionId } = result;
      assert.equal(c.subtotalMinor, 10000n);
      assert.equal(c.totalMinor, 11000n + c.shippingMinor);
      if (provider === "stripe") {
        const items = stripe.sessions.get(sessionId)!.params.line_items!;
        assert.equal(items.find(i => i.price_data?.product_data?.name === "Tip")?.price_data?.unit_amount, 1000);
      } else assert.deepEqual(purchases, [c.totalMinor]);
      const paymentId = "pi_" + randomUUID();
      const now = new Date();
      const [row] = await db.update(checkouts).set({ providerPaymentId: paymentId })
        .where(eq(checkouts.id, c.checkoutId)).returning();
      assert.equal(row.providerSessionId, sessionId);
      assert.deepEqual([row.tipMinor, row.taxMinor, row.totalMinor], [1000n, 0n, c.totalMinor]);
      const ctx = { orgId, route, eventId: randomUUID(), now };
      const placed = await withTx(db, tx => ensureOrder(tx, ctx, { id: sessionId, metadata: { org_id: orgId },
        client_reference_id: c.checkoutId, payment_intent: paymentId, customer_details: null, customer_email: c.buyerEmail,
        payment_status: "paid", amount_total: Number(c.totalMinor), currency: c.currency }, { livemode: false, settledBy: true }));
      assert.ok(placed);
      const [order] = await db.select().from(orders).where(eq(orders.id, placed.order.id));
      assert.deepEqual([order.tipMinor, order.taxMinor, order.totalMinor, order.capturedMinor], [1000n, 0n, c.totalMinor, c.totalMinor]);
      const ledger = newOrder(order.id);
      append(ledger, { type: "place", key: "place", lines: [{ line: "A", qty: 5n, amount: order.subtotalMinor }],
        shipping: { amount: order.shippingMinor }, tipMinor: order.tipMinor });
      append(ledger, { type: "pay", key: "pay", ref: paymentId, amount: order.capturedMinor });
      const paid = derive(ledger.header, ledger.entries);
      assert.equal(paid.refundable, c.totalMinor);
      assert.equal(paid.position, 0n);
      assert.equal(ledger.entries.find(entry => entry.replay_key === "sale:tip")?.amount_minor, 1000n);
      const [invoice] = await invoicesOf(db, orgId, [order.id], false, []);
      assert.equal(invoice.tipMinor, "1000");
      assert.equal(invoice.totalMinor, String(c.totalMinor));
      assert.match(invoiceHtml([invoice]), /<td>Tip<\/td><td>10.00<\/td>/);
      const id = "re_" + randomUUID();
      await withTx(db, async tx => {
        if (provider === "stripe") {
          await applyRefund(tx, { ...ctx, eventId: id }, { id: "ch_test", payment_intent: paymentId, currency: "cad",
            amount_refunded: Number(c.totalMinor), refunds: { data: [{ id, amount: Number(c.totalMinor), status: "succeeded" }] } });
        } else {
          await settleDirectRefund(tx, { kind: "refund", eventId: id, occurredAt: now.toISOString(), route, version: 1,
            providerRefundId: id, providerPaymentId: paymentId, refund: { id, paymentId, status: "succeeded",
              amount: { minor: c.totalMinor, currency: c.currency } } }, now);
        }
      });
      const [refunded] = await db.select().from(orders).where(eq(orders.id, order.id));
      assert.equal(refunded.refundedMinor, order.totalMinor);
      append(ledger, { type: "outside_refund", key: id, refundId: id, ref: paymentId, amount: refunded.refundedMinor });
      const settled = derive(ledger.header, ledger.entries);
      assert.deepEqual([settled.netPaid, settled.position, settled.refundable], [0n, 0n, 0n]);
      const secret = randomUUID();
      const buyer = orderStatusRoutes(db, customerDepsFromEnv({ ARCHWAY_CUSTOMER_SECRET: secret }, emailDepsFromEnv({})));
      const receipt = await buyer.request(orderStatusLink("", secret, refunded).replace("?", "/receipt?"));
      assert.equal(receipt.status, 200);
      const html = await receipt.text();
      assert.match(html, /<td>Tip<\/td><td>10.00<\/td>/);
      assert.match(html, /<td>Net paid<\/td><td>0.00<\/td>/);
      assert.deepEqual(await checkInvariants(pool), []);
    });
  });
}
