import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { adyenAuthorizationDeadline } from "../payments/adyen-webhooks.ts";
import { adyenPrimaryShop, useSharedAdyenDb } from "../payments/adyen-test-support.ts";
import { minorAsNumber } from "../money/money.ts";
import { startLabelProviders } from "../fulfillment/label-test-support.ts";
import { buyInput, buyShippingLabel } from "../fulfillment/labels.ts";
import { expandSettings } from "../shop/settings.ts";
import { writeCart } from "../cart/cart.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { buildExecutors } from "../governance/executors.ts";
import { checkouts, fraudEvaluations, fulfillmentServices, fulfillmentOrders, fulfillments, giftCardLedger, landedCostOperations, landedCostQuotes, orderLines, orders, outbox, paymentTransactions, providerOperations, sellingPlans, shops } from "../db/schema.ts";
import { applyFraudResult } from "../fraud/service.ts";
import { issueGiftCard } from "../giftcards/store.ts";
import { captureAuthorizedOrder, readCaptureBalance, voidAuthorizedOrder } from "./capture.ts";
import { registerMerchantAccount, registerPaymentAccount, registerTaxAccount } from "../payments/accounts.ts";
import { anrokTaxProvider } from "../tax/anrok-adapter.ts";
import { avalaraTaxProvider } from "../tax/avalara-adapter.ts";
import { FakeAnrok } from "../tax/fake-anrok.ts";
import { FakeAvalara } from "../tax/fake-avalara.ts";
import { receiveEvent } from "../webhooks/stripe.ts";
import { GROUP_BODY, planCart, world as subscriptionWorld } from "../subscriptions/test-support.ts";
import { ManualStripe, setup } from "../checkout/manual-capture-test-support.ts";
import { fixture } from "../checkout/checkout-page-test-support.ts";
import { prepareCheckout, sessionParams, startCheckout } from "../checkout/start.ts";
import { recordSaleTax, sweepStripeTax } from "../checkout/tax-sale.ts";
import { StatusReconciler } from "../checkout/status-reconcile.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, levelOf, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import { confirmBraintree, startBraintree } from "../checkout/braintree.ts";
import { confirmHostedCard, startHostedCard } from "../checkout/hosted-card.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { currentTotal, editOrder } from "./edit.ts";
import { authorizeNetGateway } from "../payments/authorizenet-adapter.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { FakeAuthorizeNet } from "../payments/fake-authorizenet.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { FakeNmi } from "../payments/fake-nmi.ts";
import { nmiGateway } from "../payments/nmi-adapter.ts";
import { StubFulfillmentProvider } from "../fulfillment/stub.ts";
import { withLandedCostPort } from "../landed-cost/provider.ts";
import { zonosCart } from "../landed-cost/test-support.ts";
import { sweepLandedCost } from "../landed-cost/worker.ts";
import { append, readEntries, readHeader } from "../money/append.ts";
import { derive } from "../money/ledger.ts";
import { ruleRows } from "../money/ledger-test-support.ts";
import { StripeGatewayAdapter } from "../payments/stripe-adapter.ts";
import { sweepAuthorizations } from "./authorization-expiry.ts";
import { cancelOrder } from "./cancel.ts";
import { orderExecutors } from "./executors.ts";

let sharedDbPromise: Promise<Awaited<ReturnType<typeof testDatabase>>> | undefined;
const getSharedDb = () => (sharedDbPromise ??= testDatabase("manual_checkout_shared"));
let releaseSharedAdyenDb: (() => Promise<void>) | undefined;
before(() => { releaseSharedAdyenDb = useSharedAdyenDb("mc_adyen_shared"); });
after(async () => {
  await releaseSharedAdyenDb?.();
  if (sharedDbPromise) {
    const db = await sharedDbPromise.catch(() => undefined);
    await db?.drop();
  }
});

test("V-W4-CAP1 subscriptions and zero card balances stay automatic", () => {
  const deps = fakeDeps(new FakeStripe(), { paymentMethodConfiguration: "pmc_Test" });
  for (const checkout of [fixture("subscription"), { ...fixture("payment"), totalMinor: 0n }, { ...fixture("payment"), giftCardMinor: 2500n }]) {
    const params = sessionParams({ ...checkout, captureMethod: "manual" }, deps, undefined);
    assert.equal(params.payment_intent_data?.capture_method, undefined);
    assert.equal(params.allowed_payment_method_types, undefined);
    assert.equal(params.payment_method_configuration, "pmc_Test");
  }
});

test("V-W4-CAP1 card-only Stripe Tax authorization survives a settings edit and captures the full taxed amount once", async t => {
  const { db, app, shop, orgId, stripe, parent, child } = await setup(t, await getSharedDb());
  const tax = await registerTaxAccount(db, orgId, { taxProvider: "stripe_tax", accountRef: `test-${orgId.slice(0, 8)}` });
  await db.update(shops).set({ taxProvider: "stripe_tax", taxAccountId: tax.id }).where(eq(shops.orgId, orgId));
  const { checkout, sessionId, session: { params } } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  assert.equal(checkout.captureMethod, "manual");
  assert.equal(params.payment_intent_data?.capture_method, "manual");
  assert.equal(params.payment_intent_data?.metadata?.checkout_id, checkout.id);
  assert.deepEqual(params.allowed_payment_method_types, ["card"]);
  assert.equal("payment_method_configuration" in params, false);
  assert.equal(params.automatic_tax?.enabled, true);
  await assert.rejects(stripe.createSession({ ...params, payment_method_configuration: "pmc_Test" }, "incompatible"), /cannot specify both/);
  await db.update(shops).set({ captureMethod: "automatic" }).where(eq(shops.orgId, orgId));
  const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: 2800, paymentStatus: "unpaid",
    shipping: { amount: 500 }, tax: { amount: 300 } });
  stripe.authorize(session);
  stripe.capturable = 2700;
  await assert.rejects(receiveEvent(db, orgId, stripeEvent("checkout.session.completed", session), { stripe }), /authorization does not match/);
  assert.deepEqual(await db.select().from(orders).where(eq(orders.orgId, orgId)), []);
  stripe.capturable = 2800;
  const event = stripeEvent("checkout.session.completed", session);
  assert.equal((await deliver(app, orgId, event)).status, 200);
  assert.equal((await deliver(app, orgId, event)).status, 200);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  assert.deepEqual([order.captureMethod, order.financialStatus, order.authorizedMinor, order.capturedMinor, order.taxMinor],
    ["manual", "authorized", 2800n, 0n, 300n]);
  assert.equal(order.authorizationExpiresAt?.getTime(), stripe.captureBefore! * 1000);
  assert.deepEqual((await db.select().from(paymentTransactions).where(eq(paymentTransactions.orgId, orgId))).map(tx => [tx.kind, tx.providerAccountId, tx.merchantAccountId, tx.providerPaymentId]),
    [["authorization", parent.id, child.id, session.payment_intent]]);
  const topics = async () => (await db.select().from(outbox).where(eq(outbox.orgId, orgId))).map(r => r.topic).filter(t => t === "orders/create" || t === "orders/paid");
  assert.deepEqual(await topics(), ["orders/create"]);
  const capture = (amountMinor?: bigint) => captureAuthorizedOrder(db, orgId, order.id, { requestId: randomUUID(), stripe, actor: "test", amountMinor });
  await assert.rejects(capture(1500n));
  assert.deepEqual(stripe.captured, []);
  const paid = await capture();
  assert.deepEqual([paid.financialStatus, paid.authorizedMinor, paid.capturedMinor, paid.taxMinor], ["paid", 2800n, 2800n, 300n]);
  assert.deepEqual(stripe.captured, [2800]);
  assert.deepEqual((await topics()).sort(), ["orders/create", "orders/paid"]);
});

test("V-W4-CAP1 capturable update orders once, opens fraud evaluation, and confirmed cancellation releases stock", async t => {
  const { db, pool, app, shop, orgId, stripe } = await setup(t, await getSharedDb());
  const account = randomUUID();
  await pool.query("insert into base.cm__fraud_accounts (org_id, id, fraud_provider, account_ref, live) values ($1, $2, 'signifyd', 'test', false)", [orgId, account]);
  await pool.query("update base.cm__shops set fraud_provider='signifyd', fraud_account_id=$2 where org_id=$1", [orgId, account]);
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: 2500, paymentStatus: "unpaid" });
  stripe.authorize(session);
  stripe.captureBefore = undefined;
  const intent = await stripe.retrievePaymentIntent(session.payment_intent!);
  assert.equal((await deliver(app, orgId, stripeEvent("payment_intent.amount_capturable_updated", intent))).status, 200);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  assert.equal(order.financialStatus, "authorized");
  assert.equal(order.authorizationExpiresAt?.getTime(), checkout.createdAt.getTime() + 5 * 86_400_000);
  assert.equal((await deliver(app, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
  const evaluations = await db.select().from(fraudEvaluations).where(eq(fraudEvaluations.orgId, orgId));
  assert.equal(evaluations.length, 1);
  const declined = await withTx(db, tx => applyFraudResult(tx, orgId, evaluations[0].id, {
    provider: "signifyd", eventId: randomUUID(), caseId: checkout.id, decision: "decline", guarantee: null,
    claimId: null, providerRevision: new Date().toISOString(), score: null, reasonCodes: [],
  }, new Date()));
  assert.equal(declined.applied, true);
  await assert.rejects(captureAuthorizedOrder(db, orgId, order.id, { stripe, requestId: randomUUID(), actor: "staff" }), /on hold/);
  assert.deepEqual(stripe.captured, []);
  const cancel = stripeEvent("payment_intent.canceled", { ...intent, status: "canceled", amount_capturable: 0 });
  assert.equal((await deliver(app, orgId, cancel)).status, 200);
  assert.equal((await deliver(app, orgId, cancel)).status, 200);
  const [voided] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  assert.equal(voided.financialStatus, "voided");
  assert.equal((await levelOf(db, orgId, shop.A.id)).onHand, 1);
  assert.match(voided.attentionReason ?? "", /canceled/);
  assert.deepEqual((await db.select().from(paymentTransactions).where(eq(paymentTransactions.orgId, orgId))).map(tx => tx.kind).sort(), ["authorization", "void"]);
});

async function giftCart({ db, shop, orgId }: Awaited<ReturnType<typeof setup>>) {
  const code = await withTx(db, async tx => (await issueGiftCard(tx, orgId, {
    initialMinor: 500, currency: "CAD", codeSha256: null, lastCharacters: null, expiresAt: null, note: null,
  }, "test", randomUUID())).code!);
  const { cart } = await writeCart(shop.ctx, { kind: "create", input: {
    lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], giftCardCodes: [code],
    buyerIdentity: { email: "gift@example.com", countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress: {
      country: "CA", address1: "12 Old St", city: "Ottawa", province: "ON", zip: "K1A 0B1",
    } }] },
  } });
  assert.ok(cart);
  return cart;
}

test("V-W4-CAP1 a fully held gift payment settles a manual checkout without authorization", async t => {
  const world = await setup(t);
  const { db, orgId, deps, app, stripe } = world;
  const cart = await giftCart(world);
  await withOrg(orgId, () => startCheckout(db, { ...deps, stripe }, cart.credentials.token, cart.credentials.key));
  const [checkout] = await db.update(checkouts).set({ totalMinor: 500n, discountMinor: 2000n }).where(eq(checkouts.orgId, orgId)).returning();
  assert.equal(checkout.captureMethod, "manual");
  assert.equal(checkout.giftCardMinor, checkout.totalMinor);
  const session = sessionObject({ orgId, checkoutId: checkout.id, sessionId: checkout.stripeSessionId!, amountTotal: 0,
    paymentStatus: "no_payment_required", paymentIntent: null });
  assert.equal((await deliver(app, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  assert.deepEqual([order.financialStatus, order.capturedMinor, order.authorizedMinor], ["paid", checkout.totalMinor, 0n]);
  assert.deepEqual((await db.select().from(paymentTransactions).where(eq(paymentTransactions.orgId, orgId))).map(row => row.provider), ["gift_card"]);
});

test("V-W4-CAP2 Adyen requires an explicit valid zone and caps future authorization times", () => {
  const now = new Date("2026-03-02T00:00:00Z");
  for (const date of [null, "", "invalid", "2026-02-30T00:00:00Z", "2026-03-01T00:00:00"]) {
    assert.equal(adyenAuthorizationDeadline(date, now), undefined);
  }
  assert.equal(adyenAuthorizationDeadline("2026-03-01T02:00:00+02:00", now)?.toISOString(), "2026-03-06T00:00:00.000Z");
  assert.equal(adyenAuthorizationDeadline("2026-03-03T00:00:00Z", now)?.toISOString(), "2026-03-07T00:00:00.000Z");
});

async function mixedAuthorization(t: TestContext) {
  const world = await setup(t, await getSharedDb());
  const { db, shop, orgId, deps, stripe } = world;
  const cart = await giftCart(world);
  await withOrg(orgId, () => startCheckout(db, { ...deps, stripe }, cart.credentials.token, cart.credentials.key));
  const [checkout] = await db.select().from(checkouts).where(eq(checkouts.orgId, orgId));
  assert.equal(checkout.giftCardMinor, 500n);
  const sessionId = checkout.stripeSessionId!;
  stripe.authorize(sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: 2000, paymentStatus: "unpaid" }));
  const reconciler = new StatusReconciler(db, deps, undefined, { graceMs: 0 });
  assert.deepEqual(await reconciler.check(checkout, sessionId), { kind: "order" });
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  assert.deepEqual([order.authorizedMinor, order.capturedMinor], [2000n, 0n]);
  const holds = async () => (await db.select().from(giftCardLedger).where(eq(giftCardLedger.orgId, orgId))).filter(e => e.refId === checkout.id).map(e => e.kind).sort();
  assert.deepEqual(await holds(), ["pending"]);
  return { ...world, order, holds };
}

test("V-W4-CAP1 polling verifies mixed tender and leaves the gift hold open through authorization", async t => {
  const { db, orgId, order, holds, stripe } = await mixedAuthorization(t);
  const paid = await captureAuthorizedOrder(db, orgId, order.id, { requestId: randomUUID(), stripe, actor: "test" });
  assert.deepEqual([paid.capturedMinor, paid.authorizedMinor], [2500n, 2000n]);
  assert.deepEqual(await holds(), ["commit", "pending"]);
});

test("V-W4-CAP1 a signed success can settle a timed-out capture only for the dispatched amount", async t => {
  const { db, app, shop, orgId, stripe } = await setup(t, await getSharedDb());
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: 2500, paymentStatus: "unpaid" });
  stripe.authorize(session);
  assert.equal((await deliver(app, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  stripe.loseResponse = true;
  await assert.rejects(captureAuthorizedOrder(db, orgId, order.id, { requestId: randomUUID(), stripe, actor: "test" }), /pending/);
  const intent = await stripe.retrievePaymentIntent(session.payment_intent!);
  await assert.rejects(receiveEvent(db, orgId, stripeEvent("payment_intent.succeeded", { ...intent, amount_received: 2000 }), { stripe }), /amount mismatch/);
  assert.equal((await db.select().from(orders).where(eq(orders.orgId, orgId)))[0].financialStatus, "authorized");
  const event = stripeEvent("payment_intent.succeeded", { ...intent, amount_received: 2500 });
  assert.equal((await deliver(app, orgId, event)).status, 200);
  assert.equal((await deliver(app, orgId, event)).status, 200);
  assert.equal((await db.select().from(orders).where(eq(orders.orgId, orgId)))[0].capturedMinor, 2500n);
  assert.deepEqual(stripe.captured, [2500]);
});

for (const provider of ["avalara", "anrok"] as const) {
  test(`V-W4-CAP2 ${provider} calculates before authorization and books one tax sale only after capture`, async t => {
    const world = await setup(t, await getSharedDb());
    const { db, stripe, deps, orgId } = world;
    const server = provider === "avalara" ? new FakeAvalara() : new FakeAnrok();
    const baseUrl = await server.start();
    t.after(() => server.stop());
    const tax = server instanceof FakeAvalara
      ? avalaraTaxProvider(server.credentials, { baseUrl, env: {} })
      : anrokTaxProvider(server.credentials, { baseUrl, env: {} });
    const account = await registerTaxAccount(db, orgId, { taxProvider: provider, accountRef: tax.accountRef! });
    await db.update(shops).set({ taxProvider: provider, taxAccountId: account.id }).where(eq(shops.orgId, orgId));
    const cart = await giftCart(world);
    await withOrg(orgId, () => startCheckout(db, { ...deps, tax, stripe }, cart.credentials.token, cart.credentials.key));
    const [checkout] = await db.select().from(checkouts).where(eq(checkouts.orgId, orgId));
    assert.equal(checkout.taxMinor, 250n);
    const sessionId = checkout.stripeSessionId!;
    const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: 2250, paymentStatus: "unpaid" });
    stripe.authorize(session);
    assert.equal((await deliver(testApp(db, { ...deps, tax }), orgId, stripeEvent("checkout.session.completed", session))).status, 200);
    const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
    assert.equal(order.financialStatus, "authorized");
    await recordSaleTax(db, tax, orgId, checkout.id);
    assert.deepEqual(await sweepStripeTax(db, tax, orgId), { sales: 0, refunds: 0, failed: 0 });
    assert.deepEqual([server.calls, server.sales.size], [1, 0]);
    const paid = await captureAuthorizedOrder(db, orgId, order.id, {
      requestId: randomUUID(), stripe, actor: "test", checkout: { taxFor: id => id === provider ? tax : undefined },
    });
    assert.equal(paid.capturedMinor, 2750n);
    assert.equal(server.sales.size, 1);
    assert.ok((await db.select().from(checkouts).where(eq(checkouts.orgId, orgId)))[0].taxTransactionId);
    assert.deepEqual(await sweepStripeTax(db, tax, orgId), { sales: 0, refunds: 0, failed: 0 });
    assert.deepEqual([server.calls, server.sales.size], [2, 1]);
  });
}

test("V-W4-CAP1 a route without a capture implementation and a zero-total checkout snapshot automatic", async t => {
  const { db, shop, orgId, deps, stripe } = await setup(t, await getSharedDb());
  const unsupported = new FakeStripe();
  const started = await beginCheckout(testApp(db, fakeDeps(unsupported)), shop, unsupported, [{ variant: shop.B, quantity: 1 }]);
  assert.equal(started.checkout.captureMethod, "automatic");
  await db.update(shops).set({ flatShippingMinor: 0n }).where(eq(shops.orgId, orgId));
  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], ["FREE"], "free@example.com",
    { country: "CA", address1: "12 Old St", city: "Ottawa", province: "ON", zip: "K1A 0B1" });
  const result = await withOrg(orgId, () => startCheckout(db, { ...deps, stripe }, cart.token, cart.key));
  assert.equal(result.kind, "paid");
  assert.equal((await db.select().from(checkouts).where(eq(checkouts.cartId, cart.id)))[0].captureMethod, "automatic");
  assert.equal((await db.select().from(orders).where(eq(orders.orgId, orgId)))[0].captureMethod, "automatic");
  assert.equal(stripe.sessions.size, 0);
});

test("V-W4-CAP1 mixed recurring and one-off cart snapshots automatic", async t => {
  const w = await subscriptionWorld("manual_recurring");
  t.after(() => w.t.drop());
  const { db } = w.t;
  const { orgId } = w.shop;
  await db.update(shops).set({ captureMethod: "manual" }).where(eq(shops.orgId, orgId));
  assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  const [plan] = await db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
  const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }, { variant: w.shop.A, quantity: 1 }]);
  const stripe = new ManualStripe();
  await withOrg(orgId, () => startCheckout(db, { ...fakeDeps(stripe), stripe }, cart.token, cart.key));
  const [checkout] = await db.select().from(checkouts).where(eq(checkouts.cartId, cart.id));
  assert.deepEqual([checkout.mode, checkout.captureMethod], ["subscription", "automatic"]);
  assert.equal(stripe.sessions.get(checkout.stripeSessionId!)?.params.payment_intent_data, undefined);
});

for (const provider of ["braintree", "nmi", "authorizenet"] as const) {
  for (const kind of ["capture", "partial", "void", "lost capture", "lost void", "retry capture", "retry void"] as const) {
    test(`V-W4-CAP2 ${provider} embedded authorization and ${kind}`, async t => {
      const { db, pool } = await getSharedDb();
      const shop = await seedShop(db);
      const { orgId } = shop;
      const parent = await registerPaymentAccount(db, orgId, { paymentProvider: provider, merchantRef: `test-${orgId.slice(0, 8)}`, accepting: true, live: false });
      const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: parent.id, externalRef: "test", currency: "CAD" });
      await db.update(shops).set({ captureMethod: "manual", defaultPaymentProvider: provider, defaultPaymentAccountId: parent.id })
        .where(eq(shops.orgId, orgId));
      const email = "buyer@example.com";
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 2 }], [], email,
        { address1: "1 Test St", city: "Toronto", country: "CA", province: "ON", zip: "M5V 2T6" });
      const route = { orgId, accountId: parent.id, merchantAccountId: merchant.id, paymentProvider: provider, live: false };
      const fake = new FakeBraintree("test", "CAD");
      const nmi = new FakeNmi("fixture", "signing");
      const auth = new FakeAuthorizeNet();
      let timeout = false;
      const transport = (fetcher: typeof fetch): typeof fetch => async (...args) => {
        if (timeout) {
          timeout = false;
          throw new DOMException("Request timed out", "TimeoutError");
        }
        return fetcher(...args);
      };
      const bt = provider === "braintree" ? braintreeGateway(db, route, { environment: "sandbox",
        merchantId: `test-${orgId.slice(0, 8)}`, merchantAccountId: "test", privateKey: "fake_private", publicKey: "fake_public" }, { gateway: fake }) : undefined;
      const gateway = bt ?? (provider === "nmi"
        ? nmiGateway(db, route, { securityKey: "fixture", currency: "CAD", environment: "sandbox" }, { fetch: transport(nmi.fetch) })
        : authorizeNetGateway(db, route, { apiLoginId: "test-login", transactionKey: "test-key", currency: "CAD", environment: "sandbox" },
          { fetch: transport(auth.fetch) }));
      const checkout = fakeDeps(new FakeStripe(), {
        registry: () => new Map([[merchant.id, gateway]]),
        hostedCard: provider === "braintree" ? undefined : provider === "nmi" ? { provider, live: false, tokenizationKey: "fixture" }
          : { provider, live: false, apiLoginId: "test-login", clientKey: "public" },
      });
      const started = await withOrg(orgId, () => prepareCheckout(db, checkout, cart.token, cart.key,
        bt ? { braintreeLive: false } : { hostedCard: checkout.hostedCard }));
      assert.equal(started.kind, "created");
      if (bt) await startBraintree(db, checkout, started.checkout, cart.token);
      else await startHostedCard(db, checkout, started.checkout, cart.token);
      const [saved] = await db.select().from(checkouts).where(eq(checkouts.id, started.checkout.checkoutId));
      assert.equal(saved.captureMethod, "manual");
      if (bt) {
        assert.equal(await confirmBraintree(db, bt, saved, email, fake.nonce()), "pending");
        assert.equal(fake.sales[0].options.submitForSettlement, false);
      } else {
        const token = provider === "nmi" ? randomUUID() : JSON.stringify({ dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: randomUUID() });
        assert.equal(await confirmHostedCard(db, gateway, saved, email, token), "pending");
      }
      const [order] = await db.select().from(orders).where(eq(orders.checkoutId, saved.id));
      assert.equal(order.financialStatus, "authorized");
      assert.equal(order.authorizedMinor, saved.totalMinor);
      assert.equal(order.capturedMinor, 0n);
      assert.ok(order.authorizationExpiresAt && order.authorizationExpiresAt.getTime() > Date.now() + 4 * 86_400_000);
      assert.deepEqual(await checkInvariants(pool), []);
      let amountMinor = order.authorizedMinor;
      if (kind === "partial") {
        const [line] = await db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
        const { edit } = await editOrder(db, undefined, orgId, order.id, { by: "admin", note: "Reduce to one unit",
          ops: [{ op: "set_quantity", lineId: line.id, quantity: 1 }] }, new Date());
        amountMinor = currentTotal(order, [edit]);
        assert.ok(amountMinor < order.authorizedMinor);
      }
      const operation = kind.endsWith("void") ? "void" : "capture";
      const perform = operation === "void" ? voidAuthorizedOrder : captureAuthorizedOrder;
      const request = () => perform(db, orgId, order.id, { checkout, actor: "test", requestId: randomUUID(), amountMinor });
      if (kind === "partial" && provider !== "braintree") {
        assert.equal(gateway.capabilities.supportsFinalPartialCapture, false);
        await assert.rejects(request(), /release the remainder/);
        assert.equal((await db.select().from(providerOperations).where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operation, "capture")))).length, 0);
        return;
      }
      if (kind.startsWith("retry")) {
        timeout = true;
        const { submitForSettlement, void: cancel } = fake.transaction;
        const fail = async (): Promise<never> => { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); };
        fake.transaction.submitForSettlement = fail;
        fake.transaction.void = fail;
        await assert.rejects(request(), /pending/);
        fake.transaction.submitForSettlement = submitForSettlement;
        fake.transaction.void = cancel;
        const [dispatch] = await db.select().from(providerOperations).where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operation, operation)));
        assert.equal(dispatch.state, "unknown");
      }
      if (kind.startsWith("lost")) {
        fake.loseNextResponse = true;
        nmi.timeoutNext = true;
        auth.timeoutNext = true;
        await assert.rejects(request(), /pending/);
        assert.equal((await db.select().from(orders).where(eq(orders.id, order.id)))[0].financialStatus, "authorized");
      }
      const settled = await request();
      assert.equal(settled.financialStatus, operation === "void" ? "voided" : "paid");
      assert.equal(settled.capturedMinor, operation === "void" ? 0n : amountMinor);
      const writes = await db.select().from(providerOperations).where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operation, operation)));
      assert.deepEqual(writes.map(w => w.state), ["confirmed"]);
      if (kind.startsWith("retry")) assert.equal(writes[0].attemptFence, 2);
      if (kind === "partial") {
        const proof = await gateway.retrievePayment(order.providerPaymentId!, { timeoutMs: 3000, retries: 0 });
        assert.ok(proof.ok);
        assert.equal(proof.value.amount.minor, amountMinor);
        assert.equal(proof.value.state, "paid");
      }
      const rows = await db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id));
      assert.deepEqual(rows.map(r => r.kind).sort(), ["authorization", operation]);
      assert.ok(rows.every(r => r.status === "succeeded" && r.providerPaymentId === order.providerPaymentId &&
        r.providerAccountId === parent.id && r.merchantAccountId === merchant.id));
      assert.deepEqual(await checkInvariants(pool), []);
    });
  }
}

for (const kind of ["capture", "partial", "void"] as const) {
  test(`V-W4-CAP2 Adyen manual checkout waits for successful ${kind} receipt`, async t => {
    const w = await adyenPrimaryShop(t);
    await w.admin.db.update(shops).set({ captureMethod: "manual" }).where(eq(shops.orgId, w.orgId));
    assert.equal((await w.page()).status, 200);
    const checkout = await w.checkoutRow();
    assert.equal(checkout.captureMethod, "manual");
    assert.equal(w.fake.sessions.get(checkout.providerSessionId!)?.manualCapture, true);
    const eventDate = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const { pspReference, item } = w.fake.completeSession(checkout.providerSessionId!, { eventDate });
    assert.equal((await w.deliver(w.fake.batch([item]))).status, 200);
    assert.equal((await w.drain()).processed, 1);
    const read = async () => (await w.admin.db.select().from(orders).where(eq(orders.orgId, w.orgId)))[0];
    const order = await read();
    assert.equal(order.financialStatus, "authorized");
    assert.equal(order.authorizedMinor, checkout.totalMinor);
    assert.equal(order.authorizationExpiresAt?.getTime(), Date.parse(eventDate) + 5 * 86_400_000);
    const authorization = await w.gateway.retrievePayment(pspReference, { timeoutMs: 5000, retries: 0 });
    assert.ok(authorization.ok);
    assert.deepEqual(authorization.value.authorizationExpiresAt, order.authorizationExpiresAt);
    let amountMinor = order.authorizedMinor;
    if (kind === "partial") {
      const [line] = await w.admin.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
      const { edit } = await withOrg(w.orgId, () => editOrder(w.db, undefined, w.orgId, order.id, { by: "admin", note: "Reduce to one unit",
        ops: [{ op: "set_quantity", lineId: line.id, quantity: 1 }] }, new Date()));
      amountMinor = currentTotal(order, [edit]);
      assert.ok(amountMinor < order.authorizedMinor);
    }
    const operation = kind === "void" ? "void" : "capture";
    const perform = operation === "capture" ? captureAuthorizedOrder : voidAuthorizedOrder;
    await assert.rejects(withOrg(w.orgId, () => perform(w.db, w.orgId, order.id, {
      actor: "test", requestId: randomUUID(), checkout: w.deps, amountMinor,
    })), /pending/);
    assert.equal((await read()).financialStatus, "authorized");
    const op = (await w.operations()).find(o => o.operation === operation);
    assert.ok(op?.remoteId);
    const outcome = w.fake.notification({ eventCode: operation === "capture" ? "CAPTURE" : "CANCELLATION",
      originalReference: pspReference, pspReference: op.remoteId, merchantReference: op.operationKey, amount: { currency: "CAD", value: minorAsNumber(amountMinor) } });
    assert.equal((await w.deliver(w.fake.batch([outcome]))).status, 200);
    assert.equal((await w.drain()).processed, 1);
    const settled = await read();
    assert.equal(settled.financialStatus, operation === "capture" ? "paid" : "voided");
    const proof = await w.gateway.retrievePayment(pspReference, { timeoutMs: 5000, retries: 0 });
    assert.ok(proof.ok);
    assert.equal(proof.value.state, settled.financialStatus);
    assert.equal(proof.value.amount.minor, amountMinor);
    const rows = await w.admin.db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id));
    assert.deepEqual(rows.map(r => r.kind).sort(), ["authorization", operation]);
    assert.deepEqual(await checkInvariants(w.admin.pool), []);
  });
}

async function authorized(t: TestContext, method: "manual" | "manual_on_fulfill" = "manual", isolated = false) {
  const f = await setup(t, isolated ? undefined : await getSharedDb());
  const { db, shop, stripe, orgId, app } = f;
  await db.update(shops).set({ captureMethod: method }).where(eq(shops.orgId, orgId));
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }]);
  const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: 2500, paymentStatus: "unpaid" });
  stripe.authorize(session);
  const response = await deliver(app, orgId, stripeEvent("checkout.session.completed", session));
  assert.equal(response.status, 200, await response.text());
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  assert.equal(order.financialStatus, "authorized");
  const request = () => ({ requestId: randomUUID(), actor: "staff", stripe });
  return { ...f, order, request };
}

const cancellation = { restock: true, cancelSubscription: false, reason: "customer", note: null, by: null } as const;

test("V-W4-CAP2 capture, void and cancellation serialize across request keys", async t => {
  const { db, pool, stripe, orgId, order, request } = await authorized(t, "manual", true);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const capture = stripe.capturePaymentIntent.bind(stripe);
  stripe.capturePaymentIntent = async (...args) => {
    entered.resolve();
    await release.promise;
    return capture(...args);
  };
  const first = captureAuthorizedOrder(db, orgId, order.id, request());
  await entered.promise;
  try {
    await assert.rejects(captureAuthorizedOrder(db, orgId, order.id, request()), /in progress/);
    await assert.rejects(voidAuthorizedOrder(db, orgId, order.id, request()), /in progress/);
    await assert.rejects(cancelOrder(db, stripe, orgId, randomUUID(), order.id, cancellation, "staff", new Date()), /in progress/);
  } finally { release.resolve(); }
  assert.equal((await first).financialStatus, "paid");
  assert.deepEqual(stripe.captured, [2500]);
  assert.equal(stripe.canceledIntents.length, 0);
  assert.deepEqual(await checkInvariants(pool), []);
  await pool.query(`insert into base.cm__payment_transactions
    (org_id,id,order_id,provider,kind,status,provider_event_id,amount_minor,currency,provider_account_id,merchant_account_id,provider_payment_id,stripe_object_id)
    select org_id,gen_random_uuid(),order_id,provider,kind,status,'manual_capture_duplicate',amount_minor,currency,provider_account_id,merchant_account_id,provider_payment_id,stripe_object_id
    from base.cm__payment_transactions where kind='capture'`);
  assert.ok((await checkInvariants(pool)).some(v => v.invariant === "order_single_settled_sale"));
});

test("V-W4-CAP2 a committed quantity reduction permits one final Stripe partial", async t => {
  const { db, pool, orgId, order, stripe, request } = await authorized(t);
  const [line] = await db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
  const partial = () => captureAuthorizedOrder(db, orgId, order.id, { ...request(), amountMinor: 1500n });
  await assert.rejects(partial(), /documented/);
  assert.deepEqual(stripe.captured, []);
  await editOrder(db, stripe, orgId, order.id, { by: "staff", note: "Remove one unit",
    ops: [{ op: "set_quantity", lineId: line.id, quantity: 1 }] }, new Date());
  const route = { orgId, paymentProvider: "stripe" as const, accountId: order.providerAccountId!, merchantAccountId: order.merchantAccountId!, live: false };
  const gateway = new StripeGatewayAdapter(route, stripe);
  const restricted = Object.create(gateway, { capabilities: { value: { ...gateway.capabilities, supportsFinalPartialCapture: false } } });
  await assert.rejects(captureAuthorizedOrder(db, orgId, order.id, { ...request(), amountMinor: 1500n,
    checkout: { registry: () => new Map([[route.merchantAccountId, restricted]]) } }), /remainder/);
  assert.deepEqual(stripe.captured, []);
  const paid = await partial();
  assert.deepEqual([paid.authorizedMinor, paid.capturedMinor, stripe.capturable], [2500n, 1500n, 0]);
  await assert.rejects(partial());
  assert.deepEqual(stripe.captured, [1500]);
  const [event] = await db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "orders/paid")));
  assert.equal((event.payload as Record<string, unknown>).payment_minor, "1500");
  assert.deepEqual(await checkInvariants(pool), []);
});

test("V-W4-CAP2 authorized cancellation dispatches a single void", async t => {
  const { db, pool, stripe, orgId, order, request } = await authorized(t);
  stripe.cancelPaymentIntent = async (id, key) => {
    assert.equal(id, order.providerPaymentId);
    assert.ok(key);
    assert.equal(stripe.status, "requires_capture");
    stripe.canceledIntents.push(id);
    stripe.status = "canceled";
    return { id, status: "canceled", amount: 2500, currency: "cad", livemode: false, metadata: stripe.session!.metadata };
  };
  const result = await cancelOrder(db, stripe, orgId, randomUUID(), order.id, cancellation, "staff", new Date());
  assert.equal(result.order.financialStatus, "voided");
  await assert.rejects(voidAuthorizedOrder(db, orgId, order.id, request()));
  assert.deepEqual(stripe.canceledIntents, [order.providerPaymentId]);
  assert.equal((await db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "orders/cancelled")))).length, 1);
  assert.deepEqual(await checkInvariants(pool), []);
});

function shipping(db: Awaited<ReturnType<typeof setup>>["db"], orgId: string, id: string, stripe: ManualStripe) {
  const carrier = new StubFulfillmentProvider();
  const create = orderExecutors({ stripe, fulfillment: { carrier } }, () => {})["cm.fulfillment.create"]!;
  const ship = (provider: string, requestId = randomUUID()) => create({ db, orgId, requestId,
    requester: { kind: "person", role: "owner", display: "Staff", id: "staff", orgId } }, { idOrNumber: id, body: { provider } });
  const blocked = async () => {
    for (const provider of ["manual", "carrier"]) await assert.rejects(ship(provider));
    assert.equal(carrier.calls, 0);
    assert.deepEqual(await db.select().from(fulfillments).where(eq(fulfillments.orgId, orgId)), []);
  };
  return { ship, blocked, carrier };
}

test("V-W4-CAP3 manual blocks both shipping paths until staff capture", async t => {
  const { db, stripe, order, orgId, request } = await authorized(t);
  const { blocked, ship } = shipping(db, orgId, order.id, stripe);
  await blocked();
  assert.deepEqual(stripe.captured, []);
  await captureAuthorizedOrder(db, orgId, order.id, request());
  assert.equal((await ship("manual")).status, 201);
});

test("V-W4-CAP3 fraud hold, expiry, decline and pending capture block both paths before the carrier", async t => {
  const { db, pool, stripe, orgId, order } = await authorized(t, "manual_on_fulfill");
  const { carrier, blocked, ship } = shipping(db, orgId, order.id, stripe);
  await db.update(orders).set({ holdReason: "Fraud review" }).where(eq(orders.id, order.id));
  await blocked();
  await db.update(orders).set({ holdReason: null, authorizationExpiresAt: new Date(0) }).where(eq(orders.id, order.id));
  await blocked();
  assert.deepEqual(stripe.captured, []);
  await db.update(orders).set({ authorizationExpiresAt: order.authorizationExpiresAt }).where(eq(orders.id, order.id));
  const capture = stripe.capturePaymentIntent.bind(stripe);
  stripe.capturePaymentIntent = async () => { throw Object.assign(new Error("Decline"), { type: "StripeCardError" }); };
  await blocked();
  stripe.capturePaymentIntent = capture;
  stripe.loseResponse = true;
  stripe.delaySettlement = true;
  await blocked();
  assert.deepEqual(stripe.captured, [2500]);
  assert.equal((await db.select().from(orders).where(eq(orders.orgId, orgId)))[0].financialStatus, "authorized");
  stripe.status = "succeeded";
  const requestId = randomUUID();
  assert.equal((await ship("carrier", requestId)).status, 201);
  assert.equal((await ship("carrier", requestId)).status, 201);
  assert.equal(carrier.calls, 1);
  assert.equal((await db.select().from(fulfillments).where(eq(fulfillments.orgId, orgId))).length, 1);
  assert.deepEqual(stripe.captured, [2500]);
  assert.deepEqual(await checkInvariants(pool), []);
});

test("V-W4-CAP4 overdue authorization needs provider expiry proof and keeps ledger parity", async t => {
  const { db, pool, order, orgId, parent, child, stripe, shop } = await authorized(t);
  const [line] = await db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
  const tx = await pool.connect();
  try {
    await tx.query("begin");
    await append(tx, orgId, order.id, { type: "place", key: "place", lines: [{ line: line.id, qty: 2n, amount: 2500n }] });
    await tx.query("commit");
    const parity = async (status: string) => {
      const entries = await readEntries(tx, orgId, order.id);
      assert.equal(derive(await readHeader(tx, orgId, order.id, entries), entries).status, status);
      assert.deepEqual(await ruleRows(tx, orgId, order.id), []);
    };
    await parity("authorized");
    const cutoff = order.authorizationExpiresAt!;
    const warn = new Date(cutoff.getTime() - 86400000);
    await db.update(orders).set({ attentionReason: "Review identity" }).where(eq(orders.id, order.id));
    assert.equal((await sweepAuthorizations(db, orgId, { now: warn, stripe })).warned, 1);
    assert.equal((await sweepAuthorizations(db, orgId, { now: warn, stripe })).warned, 0);
    assert.equal((await sweepAuthorizations(db, orgId, { now: cutoff, stripe })).unresolved, 1);
    assert.equal((await db.select().from(orders).where(eq(orders.orgId, orgId)))[0].financialStatus, "authorized");
    const route = { orgId, paymentProvider: "stripe" as const, accountId: parent.id, merchantAccountId: child.id, live: false };
    class ExpiredGateway extends StripeGatewayAdapter {
      override async retrievePayment(id: string) {
        assert.equal(id, order.providerPaymentId);
        return { ok: true as const, value: { state: "expired" as const, paymentId: id, checkoutId: order.checkoutId!,
          amount: { minor: order.authorizedMinor, currency: order.currency }, sessionId: null, chargeId: null } };
      }
    }
    const opts = { now: cutoff, checkout: { registry: () => new Map([[child.id, new ExpiredGateway(route, stripe)]]) } };
    assert.equal((await sweepAuthorizations(db, orgId, opts)).voided, 1);
    assert.equal((await sweepAuthorizations(db, orgId, opts)).voided, 0);
    const [after] = await db.select().from(orders).where(eq(orders.orgId, orgId));
    assert.match(after.attentionReason!, /Review identity.*expired/);
    assert.equal(after.status, "cancelled");
    assert.equal((await levelOf(db, orgId, shop.B.id)).committed, 0);
    assert.equal((await db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.kind, "void")))).length, 1);
    await tx.query("begin");
    await append(tx, orgId, order.id, { type: "cancel", key: "cancel" });
    await tx.query("commit");
    await parity("voided");
  } finally { tx.release(); }
  assert.deepEqual(await checkInvariants(pool), []);
});

async function authorizedDdp(_t: TestContext) {
  const { db, pool } = await getSharedDb();
  const { shop, cart, fake, port } = await zonosCart(db);
  const { orgId } = shop;
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: "stripe", merchantRef: `acct_Ddp_${orgId.slice(0, 8)}`, live: false, accepting: true });
  await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: account.merchantRef, isDefault: true });
  await db.update(shops).set({ captureMethod: "manual_on_fulfill", defaultPaymentProvider: "stripe", defaultPaymentAccountId: account.id })
    .where(eq(shops.orgId, orgId));
  const stripe = new ManualStripe();
  const deps = { ...fakeDeps(stripe), stripe, shippingCountries: ["CA"] };
  const page = await withOrg(orgId, () => withLandedCostPort(port, () => startCheckout(db, deps, cart.token, cart.key)));
  assert.equal(page.kind, "page");
  const session = sessionObject({ orgId, checkoutId: page.checkout.checkoutId, sessionId: page.sessionId,
    amountTotal: Number(page.checkout.totalMinor), paymentStatus: "unpaid" });
  stripe.authorize(session);
  const response = await deliver(testApp(db, deps), orgId, stripeEvent("checkout.session.completed", session));
  assert.equal(response.status, 200, await response.text());
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  return { db, pool, order, orgId, stripe, port, fake };
}

test("V-W4-CAP2 a void invalidates the unused DDP quote locally", async t => {
  const { db, pool, order, orgId, stripe, fake } = await authorizedDdp(t);
  const calls = fake.calls;
  stripe.status = "canceled";
  stripe.capturable = 0;
  const intent = await stripe.retrievePaymentIntent(order.providerPaymentId!);
  await receiveEvent(db, orgId, stripeEvent("payment_intent.canceled", intent), { stripe });
  const [quote] = await db.select().from(landedCostQuotes).where(eq(landedCostQuotes.orgId, orgId));
  assert.ok(quote.expiresAt && quote.expiresAt <= new Date());
  assert.deepEqual((await db.select().from(landedCostOperations).where(eq(landedCostOperations.orgId, orgId))).map(r => r.operation), ["quote"]);
  assert.equal(fake.calls, calls);
  assert.deepEqual(await checkInvariants(pool), []);
});

test("V-W4-CAP3 frozen DDP quote and post-capture duty gate precede carrier dispatch", async t => {
  const { db, pool, order, orgId, stripe, port, fake } = await authorizedDdp(t);
  const { ship, blocked, carrier } = shipping(db, orgId, order.id, stripe);
  const [quote] = await db.select().from(landedCostQuotes).where(eq(landedCostQuotes.orgId, orgId));
  const commits = () => db.select().from(landedCostOperations).where(and(eq(landedCostOperations.orgId, orgId), eq(landedCostOperations.operation, "commit")));
  assert.deepEqual(await commits(), []);
  assert.equal(await readCaptureBalance(db, order), order.authorizedMinor);
  await db.update(landedCostQuotes).set({ expiresAt: new Date(0) }).where(eq(landedCostQuotes.id, quote.id));
  assert.equal(await readCaptureBalance(db, order), 0n, "expired duty quote blocks capture");
  await blocked();
  await db.update(landedCostQuotes).set({ expiresAt: quote.expiresAt, currency: "USD" }).where(eq(landedCostQuotes.id, quote.id));
  assert.equal(await readCaptureBalance(db, order), 0n, "a quote in another currency blocks capture");
  await blocked();
  assert.deepEqual(stripe.captured, []);
  await db.update(landedCostQuotes).set({ currency: quote.currency }).where(eq(landedCostQuotes.id, quote.id));
  assert.equal(await readCaptureBalance(db, order), order.authorizedMinor);
  await blocked();
  assert.equal(stripe.captured.length, 1);
  assert.equal((await commits()).length, 1);
  const sweep = () => withOrg(orgId, () => withLandedCostPort(port, () => sweepLandedCost(db, orgId)));
  fake.failNext = 503;
  await sweep();
  await blocked();
  await db.update(landedCostOperations).set({ nextDueAt: new Date(0) }).where(eq(landedCostOperations.operation, "commit"));
  await sweep();
  assert.equal(fake.orders.size, 1);
  assert.equal((await ship("carrier")).status, 201);
  assert.equal(carrier.calls, 1);
  assert.equal(stripe.captured.length, 1);
  assert.deepEqual(await checkInvariants(pool), []);
});

test("V-W4-CAP4 expiry leaves mixed tender held until provider cancellation", async t => {
  const { db, pool, orgId, stripe, order, holds, shop } = await mixedAuthorization(t);
  const now = order.authorizationExpiresAt!;
  await sweepAuthorizations(db, orgId, { now, stripe });
  assert.deepEqual(await holds(), ["pending"]);
  stripe.status = "canceled";
  stripe.capturable = 0;
  assert.equal((await sweepAuthorizations(db, orgId, { now, stripe })).voided, 1);
  assert.equal((await sweepAuthorizations(db, orgId, { now, stripe })).voided, 0);
  assert.deepEqual(await holds(), ["pending", "release"]);
  assert.equal((await levelOf(db, orgId, shop.A.id)).committed, 0);
  assert.deepEqual(await checkInvariants(pool), []);
});

test("V-W4-CAP3 an outbound label requires capture before a carrier purchase", async t => {
  const { db, pool, stripe, orgId, order, request } = await authorized(t, "manual_on_fulfill");
  const providers = await startLabelProviders();
  t.after(() => providers.close());
  const { key, state } = providers.account("easypost");
  const settings = expandSettings({ "shipping.rateProvider": "easypost", "shipping.easypostApiKey": key });
  await pool.query(`update base.cm__locations set address = '{"address1":"500 King St W","city":"Toronto","provinceCode":"ON","zip":"M5V 1L9","countryCode":"CA"}' where org_id = $1`, [orgId]);
  const input = buyInput({ orderId: order.id, carrierCode: "usps", serviceCode: "Priority", parcel: { weightGrams: 500 } });
  const buy = () => buyShippingLabel(db, orgId, input, settings, { baseUrls: providers.baseUrls }, request());
  await db.update(orders).set({ holdReason: "Review" }).where(eq(orders.id, order.id));
  await assert.rejects(buy(), /hold/);
  assert.equal(state.requests.length, 0);
  assert.deepEqual(stripe.captured, []);
  await db.update(orders).set({ holdReason: null }).where(eq(orders.id, order.id));
  state.nextPurchase = "paid_then_500";
  await assert.rejects(buy());
  assert.equal(state.purchases, 1);
  await db.update(orders).set({ financialStatus: "refunded", refundedMinor: 2500n }).where(eq(orders.id, order.id));
  assert.equal((await buy()).label.status, "purchased");
  assert.equal((await buy()).reused, true);
  assert.equal(state.purchases, 1);
  assert.deepEqual(stripe.captured, [2500]);
});

for (const state of ["sent", "unknown"]) {
  for (const action of ["capture", "void", "cancel", "retry_void"]) {
    test(`V-W4-CAP2 ${action} reconciles an abandoned ${state} operation`, async t => {
      const { db, orgId, order, stripe, request } = await authorized(t);
      const capture = stripe.capturePaymentIntent.bind(stripe);
      const operation = action === "retry_void" ? "order_void" : "order_capture";
      const first = request();
      const operationKey = `order:${order.id}:${first.requestId}:${order.authorizedMinor}`;
      const requestDigest = createHash("sha256").update([orgId, operation, operationKey, order.providerPaymentId].join("/")).digest("hex");
      if (state === "sent") {
        await db.insert(providerOperations).values({ orgId, operation, operationKey, requestDigest, paymentProvider: "stripe",
          providerAccountId: order.providerAccountId!, merchantAccountId: order.merchantAccountId!, remoteId: order.providerPaymentId,
          state, leaseUntil: new Date(0) });
      } else {
        const timeout = (key: string): never => {
          assert.equal(key, requestDigest);
          throw Object.assign(new Error("timeout"), { type: "StripeConnectionError" });
        };
        stripe.capturePaymentIntent = async (_id, _params, key) => timeout(key);
        stripe.cancelPaymentIntent = async (_id, key) => timeout(key);
        const start = action === "retry_void" ? voidAuthorizedOrder : captureAuthorizedOrder;
        await assert.rejects(start(db, orgId, order.id, first), /pending/);
      }
      const [prior] = await db.select().from(providerOperations).where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operation, operation)));
      assert.equal(prior.state, state);
      assert.equal(prior.requestDigest, requestDigest);
      let reads = 0;
      const retrieve = stripe.retrievePaymentIntent.bind(stripe);
      stripe.retrievePaymentIntent = async id => { reads++; return retrieve(id); };
      stripe.capturePaymentIntent = async (id, params, key) => {
        assert.equal(action, "capture");
        assert.equal(key, prior.requestDigest);
        return capture(id, params, key);
      };
      stripe.cancelPaymentIntent = async (id, key) => {
        assert.equal(key === prior.requestDigest, action === "retry_void");
        assert.equal(stripe.status, "requires_capture");
        stripe.status = "canceled";
        stripe.canceledIntents.push(id);
        return { id, status: "canceled", amount: 2500, currency: "cad", livemode: false, metadata: stripe.session!.metadata };
      };
      const result = action === "cancel" ? (await cancelOrder(db, stripe, orgId, randomUUID(), order.id, cancellation, "staff", new Date())).order
        : await (action === "capture" ? captureAuthorizedOrder : voidAuthorizedOrder)(db, orgId, order.id, request());
      assert.ok(reads >= 2);
      assert.equal(result.financialStatus, action === "capture" ? "paid" : "voided");
      const [op] = await db.select().from(providerOperations).where(eq(providerOperations.operationKey, prior.operationKey));
      assert.deepEqual([op.state, op.attemptFence], action === "capture" || action === "retry_void" ? ["confirmed", 2] : ["refused", 1]);
      assert.equal(stripe.captured.length + stripe.canceledIntents.length, 1);
    });
  }
}

test("V-W4-CAP3 a partially refunded manual order ships after capture", async t => {
  const { db, orgId, order, stripe, request } = await authorized(t);
  await captureAuthorizedOrder(db, orgId, order.id, request());
  await db.update(orders).set({ financialStatus: "partially_refunded", refundedMinor: 100n }).where(eq(orders.id, order.id));
  assert.equal((await shipping(db, orgId, order.id, stripe).ship("manual")).status, 201);
  assert.deepEqual(stripe.captured, [2500]);
});

for (const method of ["manual", "manual_on_fulfill"] as const) {
  test(`V-W4-CAP3 ${method} prevents 3PL submission before payment`, async t => {
    const { db, orgId, stripe, order } = await authorized(t, method);
    const [fo] = await db.select().from(fulfillmentOrders).where(eq(fulfillmentOrders.orderId, order.id));
    await db.insert(fulfillmentServices).values({ orgId, id: randomUUID(), locationId: fo.locationId, legacyId: 1n, name: "Warehouse", handle: "warehouse" });
    const submit = buildExecutors({ stripe })["cm.fulfillment_order.submit_request"]!;
    const run = () => submit({ db, orgId, requestId: randomUUID(), requester: { kind: "person", role: "owner", display: "Staff", id: "staff", orgId } }, { id: fo.id, body: {} });
    const calls = () => db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "fulfillment_orders/fulfillment_request_submitted")));
    const capture = stripe.capturePaymentIntent.bind(stripe);
    stripe.capturePaymentIntent = async () => { throw Object.assign(new Error("Decline"), { type: "StripeCardError" }); };
    await assert.rejects(run(), /capture before shipment|operation declined/);
    assert.equal((await calls()).length, 0);
    assert.equal((await db.select().from(fulfillmentOrders).where(eq(fulfillmentOrders.orgId, orgId)))[0].requestStatus, "unsubmitted");
    assert.equal((await db.select().from(providerOperations).where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operation, "order_capture")))).length, method === "manual" ? 0 : 1);
    if (method === "manual") return;
    stripe.capturePaymentIntent = capture;
    assert.equal((await run()).status, 200);
    assert.deepEqual(stripe.captured, [2500]);
    assert.equal((await calls()).length, 1);
  });
}

test("V-W4-CAP4 overdue Adyen requires operator verification without cancellation", async t => {
  const w = await adyenPrimaryShop(t);
  await w.admin.db.update(shops).set({ captureMethod: "manual" }).where(eq(shops.orgId, w.orgId));
  assert.equal((await w.page()).status, 200);
  const { item } = w.fake.completeSession((await w.checkoutRow()).providerSessionId!);
  assert.equal((await w.deliver(w.fake.batch([item]))).status, 200);
  assert.equal((await w.drain()).processed, 1);
  const read = async () => (await w.admin.db.select().from(orders).where(eq(orders.orgId, w.orgId)))[0];
  const now = (await read()).authorizationExpiresAt!;
  const sweep = () => withOrg(w.orgId, () => sweepAuthorizations(w.db, w.orgId, { now, checkout: w.deps }));
  assert.equal((await sweep()).unresolved, 1);
  assert.equal((await sweep()).warned, 0);
  assert.match((await read()).attentionReason!, /verify cancellation with Adyen/);
  assert.equal((await read()).financialStatus, "authorized");
});

for (const status of ["succeeded", "canceled"] as const) {
  test(`V-W4-CAP2 out-of-band Stripe ${status} requires review without webhook retries`, async t => {
    const { db, orgId, stripe, app, order } = await authorized(t);
    const intent = await stripe.retrievePaymentIntent(order.providerPaymentId!);
    const paid = status === "succeeded";
    const deliverOne = () => deliver(app, orgId, stripeEvent(paid ? "payment_intent.succeeded" : "payment_intent.canceled",
      { ...intent, amount: paid ? 2500 : 2000, amount_received: paid ? 2500 : 0, amount_capturable: 0, status }));
    assert.equal((await deliverOne()).status, 200);
    const [first] = await db.select().from(orders).where(eq(orders.orgId, orgId));
    assert.match(first.attentionReason!, paid ? /capture has no matching request/ : /void amount/);
    assert.equal((await deliverOne()).status, 200);
    const [second] = await db.select().from(orders).where(eq(orders.orgId, orgId));
    assert.equal(second.version, first.version);
    assert.equal(second.financialStatus, "authorized");
  });
}
