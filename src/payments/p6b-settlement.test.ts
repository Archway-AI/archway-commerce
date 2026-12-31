import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { checkInvariants } from "../checkout/invariants.ts";
import { prepareCheckout } from "../checkout/start.ts";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";
import { checkouts, orders, paymentTransactions, providerEvents, providerOperations, shops, shopSecrets, shopSettingsRows, disputes, providerPayouts } from "../db/schema.ts";
import { withOrg } from "../db/org-scope.ts";
import { drainProviderEvents } from "../ops/provider-replay-worker.ts";
import { sealSecret } from "../shop/secrets.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { checkoutDepsFromEnv } from "../checkout/config.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { registerMerchantAccount, registerPaymentAccount, retirePaymentAccount } from "./accounts.ts";
import { nmiGateway } from "./nmi-adapter.ts";
import { authorizeNetGateway } from "./authorizenet-adapter.ts";
import { syncGatewayBatches } from "./gateway-finance.ts";
import { settleGatewayCheckout } from "./gateway-settlement.ts";
import { FakeNmi } from "./fake-nmi.ts";
import { FakeAuthorizeNet } from "./fake-authorizenet.ts";
import type { Result } from "./port.ts";

const options = { retries: 0, timeoutMs: 3000 } as const;
async function value<T>(result: Result<T>) {
  const r = await result;
  assert.ok(r.ok, JSON.stringify(r.ok ? null : r.error));
  return r.value;
}

async function setup(t: TestContext, provider: "nmi" | "authorizenet", scenario: "sale" | "held" | "lost" | "manual" = "sale") {
  const { db, pool, drop } = await testDatabase("p6b_settlement");
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const account = await registerPaymentAccount(db, orgId, { paymentProvider: provider, merchantRef: "test", accepting: true, live: false });
  const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: "test", currency: "CAD" });
  await db.update(shops).set({ defaultPaymentAccountId: account.id, defaultPaymentProvider: provider });
  const expEnv = { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
  const settings = { ...settingsFromEnv({ ...expEnv, PAYMENTS_PRIMARY_PROVIDER: provider, NMI_SECURITY_KEY: "fixture", NMI_TOKENIZATION_KEY: "public",
    NMI_WEBHOOK_SIGNING_KEY: "signing", NMI_ENVIRONMENT: "sandbox", AUTHORIZENET_API_LOGIN_ID: "test-login",
    AUTHORIZENET_TRANSACTION_KEY: "test-key", AUTHORIZENET_CLIENT_KEY: "public", AUTHORIZENET_SIGNATURE_KEY: "ab".repeat(64),
    AUTHORIZENET_ENVIRONMENT: "sandbox" }), commerce: { currency: "CAD" } };
  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "buyer@example.com",
    { address1: "1 Test St", city: "Toronto", country: "CA", province: "ON", zip: "M5V 2T6" });
  const deps = checkoutDepsFromEnv(expEnv, settings);
  const prepared = await withOrg(orgId, () => prepareCheckout(db, deps, cart.token, cart.key, { hostedCard: { provider, live: false } }));
  assert.equal(prepared.kind, "created");
  const { checkoutId, totalMinor, hostedCardRoute: route } = prepared.checkout;
  assert.ok(route);
  const nmi = new FakeNmi("fixture", "signing");
  const anet = new FakeAuthorizeNet();
  anet.holdNext = scenario === "held";
  let now = new Date();
  const clock = () => now;
  anet.now = clock;
  const gateway = provider === "nmi"
    ? nmiGateway(db, route, { securityKey: "fixture", currency: "CAD", environment: "sandbox" }, { fetch: nmi.fetch, now: clock })
    : authorizeNetGateway(db, route, { apiLoginId: "test-login", transactionKey: "test-key", currency: "CAD", environment: "sandbox" },
      { fetch: anet.fetch, now: clock });
  const session = await value(gateway.createSession({ checkoutId, key: randomUUID(), amount: { minor: totalMinor, currency: "CAD" },
    capture: scenario === "manual" ? "manual" : "auto", method: "embedded", snapshotId: checkoutId, returnUrl: "https://example.test" }, options));
  const drain = () => drainProviderEvents(db, { scheduledRegistry: async () => new Map([[merchant.id, gateway]]) }, orgId, undefined, undefined, undefined, expEnv);
  const processor = provider === "nmi" ? nmi : anet;
  processor.timeoutNext = scenario === "lost";
  const response = await gateway.confirm({ key: randomUUID(), sessionId: session.id, token: provider === "nmi" ? "fixture-token"
    : JSON.stringify({ dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "opaque-token" }) }, options);
  if (scenario === "lost") {
    assert.equal(response.ok, false);
    assert.equal((await db.select().from(orders)).length, 0);
    const [op] = await db.update(providerOperations).set({ nextDueAt: new Date(0) })
      .where(eq(providerOperations.operation, "confirm")).returning();
    assert.equal(op.state, "unknown");
    await drain();
    await drain();
  }
  const payment = response.ok ? response.value : await value(gateway.retrieveSessionStatus(session.id, options));
  const paymentId = payment.paymentId!;
  const app = webhookRoutes(db, deps, undefined, { env: expEnv });
  const post = async (body: string, mode: "original" | "tampered" | "unconfigured" | "retired" = "original", config = settings) => {
    const headers = new Headers();
    if (provider === "nmi") {
      const signer = mode === "retired" ? new FakeNmi("fixture", "previous") : nmi;
      headers.set("Webhook-Signature", signer.signWebhook(body, randomUUID()));
    } else {
      const signer = mode === "retired" ? new FakeAuthorizeNet({ signatureKey: "cd".repeat(64) }) : anet;
      headers.set("X-ANET-Signature", signer.signWebhook(body));
    }
    return withOrg(orgId, () => withShopSettings(orgId, mode === "unconfigured" ? settingsFromEnv({}) : config, () =>
      app.request(`/webhooks/payments/${provider}/${orgId}`, { method: "POST", body: mode === "tampered" ? body + " " : body, headers })));
  };
  const settle = () => settleGatewayCheckout(db, route, payment, now);
  const expire = async () => {
    now = new Date(now.getTime() + 73 * 3600000);
    await db.update(providerOperations).set({ nextDueAt: new Date(0) }).where(eq(providerOperations.operation, "confirm"));
  };
  const invariant = async () => assert.deepEqual(await checkInvariants(pool), []);
  return { orgId, db, settings, gateway, payment, paymentId, nmi, anet, post, drain, settle, expire, invariant };
}

for (const provider of ["nmi", "authorizenet"] as const) {
  test(provider + " routes signed deliveries to exactly one active or retired account", async t => {
    const { db, orgId, settings, gateway, paymentId, post } = await setup(t, provider);
    const previous = process.env.ARCHWAY_SECRETS_KEY;
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    t.after(() => {
      if (previous === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
      else process.env.ARCHWAY_SECRETS_KEY = previous;
    });
    const field = provider === "nmi" ? "nmi.webhookSigningKey" : "authorizenet.signatureKey";
    const key = provider === "nmi" ? "previous" : "cd".repeat(64);
    const { name, keyId, ciphertext } = sealSecret(orgId, field, key, randomUUID());
    await db.insert(shopSecrets).values({ orgId, name, keyId, ciphertext });
    const mode = { [provider + ".environment"]: "sandbox" };
    await db.insert(shopSettingsRows).values({ orgId, settings: mode })
      .onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings: mode } });
    const retired = gateway.route;
    await retirePaymentAccount(db, orgId, retired.accountId);
    const active = await registerPaymentAccount(db, orgId, { paymentProvider: provider, merchantRef: "new", accepting: true, live: false });
    const child = await registerMerchantAccount(db, orgId, { providerAccountId: active.id, externalRef: "new", currency: "CAD" });
    const body = (id: string) => JSON.stringify(provider === "nmi"
      ? { event_id: id, event_type: "transaction.sale.success", event_body: { transaction_id: paymentId } }
      : { notificationId: id, eventType: "net.authorize.payment.authcapture.created", payload: { id: paymentId } });
    const shared = { ...settings, nmi: { ...settings.nmi, webhookSigningKey: "previous" },
      authorizenet: { ...settings.authorizenet, signatureKey: "cd".repeat(64) } };
    assert.equal((await post(body("shared"), "retired", shared)).status, 503);
    assert.equal((await post(body("tampered"), "tampered")).status, 401);
    assert.equal((await post(body("retired"), "retired")).status, 200);
    assert.equal((await post(body("active"))).status, 200);
    const events = await db.select().from(providerEvents).orderBy(providerEvents.eventId);
    assert.deepEqual(events.map(e => [e.eventId, e.providerAccountId, e.merchantAccountId]), [
      ["active", active.id, child.id], ["retired", retired.accountId, retired.merchantAccountId],
    ]);
  });

  test(provider + " void releases a manual authorization without a sale", async t => {
    const { db, gateway, paymentId, payment, invariant } = await setup(t, provider, "manual");
    assert.equal(payment.state, "authorized");
    const voided = await value(gateway.void({ key: randomUUID(), paymentId }, options));
    await settleGatewayCheckout(db, gateway.route, voided, new Date());
    assert.equal((await db.select().from(checkouts))[0].status, "expired");
    assert.equal((await db.select().from(paymentTransactions)).length, 0);
    assert.equal((await db.select().from(orders)).length, 0);
    await invariant();
  });

  test(provider + " worker recovers a lost confirmation without a webhook or another charge", async t => {
    const { db, nmi, anet, paymentId, invariant } = await setup(t, provider, "lost");
    assert.equal(provider === "nmi" ? nmi.writes : anet.calls.filter(c => c === "createTransactionRequest").length, 1);
    assert.equal((await db.select().from(orders)).length, 1);
    assert.deepEqual((await db.select().from(paymentTransactions)).map(s => s.providerObjectId), [paymentId]);
    await invariant();
  });

  test(provider + " confirms concurrently with signed replay, retains identity after erasure and settles partial refunds", async t => {
    const { db, gateway, paymentId, nmi, anet, post, drain, settle, invariant } = await setup(t, provider);
    const body = JSON.stringify(provider === "nmi"
      ? { event_id: "sale", event_type: "transaction.sale.success", event_body: { transaction_id: paymentId } }
      : { notificationId: "sale", eventType: "net.authorize.payment.authcapture.created", payload: { id: paymentId } });
    assert.equal((await post(body, "unconfigured")).status, 503);
    assert.equal((await post(body, "tampered")).status, 401);
    assert.equal((await post("{")).status, 400);
    assert.equal((await post("x".repeat(1048577))).status, 413);
    assert.equal((await post(body)).status, 200);
    await retirePaymentAccount(db, gateway.route.orgId, gateway.route.accountId);
    const [counts] = await Promise.all([drain(), settle()]);
    assert.equal(counts.processed, 1);
    assert.equal((await db.select().from(orders)).length, 1);
    const sales = await db.select().from(paymentTransactions);
    assert.deepEqual(sales.map(s => [s.provider, s.providerPaymentId, s.providerObjectId]), [[provider, paymentId, paymentId]]);
    await db.update(providerEvents).set({ payload: {} });
    assert.equal((await post(body)).status, 200);
    assert.deepEqual((await db.select().from(providerEvents)).map(e => e.payload), [{}]);
    if (provider === "nmi") nmi.settle(paymentId);
    else anet.settle();
    for (const minor of [123n, 456n]) {
      const refund = await value(gateway.refund({ key: randomUUID(), paymentId, amount: { minor, currency: "CAD" } }, options));
      if (provider === "nmi") nmi.settle(refund.id);
      else anet.settle();
      await drain();
    }
    assert.equal((await db.select().from(orders))[0].refundedMinor, 579n);
    if (provider === "nmi") {
      assert.equal((await post(JSON.stringify({ event_id: "dispute", event_type: "chargeback.created",
        event_body: { transaction_id: paymentId, chargeback_id: "cb1", amount: "1.00" } }))).status, 200);
      assert.equal((await drain()).processed, 1);
      assert.equal((await db.select().from(disputes)).length, 1);
    }
    await Promise.all([syncGatewayBatches(db, gateway), syncGatewayBatches(db, gateway)]);
    const batches = await db.select().from(providerPayouts);
    assert.ok(batches.length > 0 && batches.every(row => row.kind === "batch" && row.paymentProvider === provider));
    await invariant();
  });
}

for (const outcome of ["approved", "declined", "timeout"] as const) {
  test("Authorize.Net review " + outcome + " resolves without premature sale or order", async t => {
    const { db, paymentId, payment, anet, post, drain, settle, expire, invariant } = await setup(t, "authorizenet", "held");
    assert.equal(payment.state, "processing");
    await settle();
    assert.equal((await db.select().from(orders)).length, 0);
    assert.equal((await db.select().from(paymentTransactions)).length, 0);
    if (outcome === "timeout") await expire();
    else {
      anet.review(paymentId, outcome === "approved");
      assert.equal((await post(JSON.stringify({ notificationId: outcome, eventType: "net.authorize.payment.fraud." + outcome,
        payload: { id: paymentId } }))).status, 200);
    }
    const counts = await drain();
    if (outcome !== "timeout") assert.equal(counts.processed, 1);
    await drain();
    const approved = outcome === "approved";
    assert.equal((await db.select().from(orders)).length, approved ? 1 : 0);
    assert.equal((await db.select().from(paymentTransactions)).length, approved ? 1 : 0);
    if (!approved) assert.equal((await db.select().from(checkouts))[0].status, "expired");
    if (outcome === "timeout") assert.equal((await db.select().from(providerOperations)
      .where(eq(providerOperations.operation, "confirm")))[0].lastErrorCode, "review_timeout");
    await invariant();
  });
}
