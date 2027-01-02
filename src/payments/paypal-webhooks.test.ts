import { withOrg } from "../db/org-scope.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { refundGroups, refundHistoryAt, refundTransactions } from "../orders/shopify-refunds.ts";
import { captureAuthorizedOrder } from "../orders/capture.ts";
import { paypalProviderFactory } from "./gateway-wire.ts";
import { PayPalClient } from "./paypal-client.ts";
import { createPayPalGateway, PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING } from "./paypal-adapter.ts";
import { pollPayPalOperations } from "../ops/provider-replay-worker.ts";
import { fakeDeps, FakeStripe, testApp, seedShop } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { disputes, orders, shops, paymentTransactions, providerOperations, refunds, paymentAccounts, shopSecrets, shopSettingsRows } from "../db/schema.ts";
import { sealSecret } from "../shop/secrets.ts";
import { loadShopSettings, paypalBindings } from "../shop/settings.ts";
import { paymentGatewayRegistry, paymentsFromSettings } from "../shop/payments.ts";
import { checkPaymentConnection } from "../shop/payment-probes.ts";
import { registerPayPalWebhooks } from "../webhooks/paypal.ts";
import { registerMerchantAccount, registerPaymentAccount } from "./accounts.ts";
import { FakePayPal, fakePayPalSignature } from "./fake-paypal.ts";

test("PayPal verifies and deduplicates partner capture, refund and dispute events with onboarding disabled", async t => {
  const { admin: { pool, db }, app } = await restrictedTestDatabase(t, "ppcpwebhooks");
  const previous = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (previous === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previous;
  });
  const env = {
    PAYPAL_PARTNER_BN_CODE: "BN", PAYPAL_PARTNER_TEST_CLIENT_ID: "platform",
    PAYPAL_PARTNER_TEST_CLIENT_SECRET: "test-only", PAYPAL_PARTNER_MERCHANT_ID_TEST: "partner",
    PAYPAL_PARTNER_WEBHOOK_ID_TEST: "partner_hook",
  };
  const fake = new FakePayPal(Date.now);
  const webhooks = new Hono();
  registerPayPalWebhooks(webhooks, app.db, env, fake.fetch);
  const post = (path: string, body: object, headers: Record<string, string> = {}) => {
    const id = randomUUID(), time = new Date().toISOString();
    const signature = fakePayPalSignature(id, time, path.startsWith("partner") ? "partner_hook" : "direct_hook", JSON.stringify(body));
    return webhooks.request("/webhooks/paypal/" + path, { method: "POST", body: JSON.stringify(body), headers: {
      "paypal-transmission-id": id, "paypal-transmission-time": time,
      "paypal-transmission-sig": signature, "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT", ...headers,
    } });
  };
  const revoked = { id: "E1", event_type: "MERCHANT.PARTNER-CONSENT.REVOKED", resource: { merchant_id: "SELLER" } };
  assert.equal((await post("partner/live", revoked)).status, 401);
  assert.equal((await post("partner", revoked, { "paypal-cert-url": "https://api.paypal.com.invalid/" })).status, 401);
  assert.equal((await post("partner", revoked, { "paypal-transmission-time": new Date(0).toISOString() })).status, 401);
  assert.equal(fake.requests.length, 0);
  assert.equal((await post("partner", revoked)).status, 401);
  for (const partner of [true, false]) {
    const { orgId } = await seedShop(db);
    const merchantRef = partner ? "SELLER" : "DIRECT";
    const account = partner ? (await db.insert(paymentAccounts).values({ orgId, id: randomUUID(), paymentProvider: "paypal",
      merchantRef, live: false, accepting: true, chargesEnabled: true, authMode: "oauth_partner" }).returning())[0]
      : await withOrg(orgId, () => registerPaymentAccount(db, orgId, { paymentProvider: "paypal", merchantRef, live: false, accepting: true }));
    const merchant = await withOrg(orgId, () => registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: merchantRef, isDefault: true }));
    if (!partner) {
      await db.insert(shopSettingsRows).values({ orgId, settings: { "paypal.clientId": "another", "paypal.environment": "sandbox",
        "paypal.merchantId": merchantRef, "paypal.webhookId": "direct_hook", "payments.primary": "paypal" } });
      const { keyId, ciphertext } = sealSecret(orgId, "paypal.clientSecret", "test-only", randomUUID());
      await db.insert(shopSecrets).values({ orgId, name: "paypal.clientSecret", keyId, ciphertext });
    }
    const settings = await loadShopSettings(db, orgId);
    if (!partner) assert.ok((await checkPaymentConnection("paypal", settings, env, fake.fetch)).ok);
    const payments = paymentsFromSettings(settings, env, [], orgId);
    assert.equal(payments.paypal?.clientId, partner ? "platform" : "another");
    assert.equal(payments.paypal?.merchantId, partner ? merchantRef : undefined);
    const path = partner ? "partner/test" : orgId;
    if (partner) {
      await db.update(shops).set({ defaultPaymentProvider: "paypal", defaultPaymentAccountId: account.id,
        captureMethod: "manual" }).where(eq(shops.orgId, orgId));
      const route = { paymentProvider: "paypal" as const, orgId, accountId: account.id, merchantAccountId: merchant.id, live: false };
      const options = paypalProviderFactory(settings.paypal, paypalBindings(settings), env, false).forRoute(route);
      assert.ok(options);
      const gateway = createPayPalGateway(route, new PayPalClient({ ...options, fetch: fake.fetch }));
      const deps = fakeDeps(new FakeStripe(), { paymentsShop: orgId, paypalPrimary: true, paypal: payments.paypal,
        registry: id => paymentGatewayRegistry(id, [gateway]) });
      const checkout = testApp(db, deps);
      const send = (url: string, origin: string, input: object) => withOrg(orgId, () => checkout.request(url, {
        method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(input),
      }));
      const email = "buyer@example.com";
      const session = await send("/checkout/express/session", "http://store.test", {
        email, variantId: "12", quantity: 2, wallet: "paypal",
        shippingAddress: { countryCode: "CA", provinceCode: "ON", city: "Toronto", postalCode: "M5V 1A1", address1: "1 Main St" },
      });
      assert.equal(session.status, 200);
      const { checkoutUrl, checkoutId, sessionId, revision } = await session.json();
      const url = new URL(checkoutUrl);
      fake.approve(sessionId);
      const confirmed = await send(url.pathname + "/confirm", url.origin, {
        email, key: url.searchParams.get("key"), revision, sessionId, orderID: sessionId,
      });
      assert.equal(confirmed.status, 200);
      const [placed] = await db.select().from(orders).where(eq(orders.checkoutId, checkoutId));
      const paid = await withOrg(orgId, () => captureAuthorizedOrder(db, orgId, placed.id,
        { checkout: deps, requestId: randomUUID(), actor: "owner" }));
      const paymentId = paid.providerChargeId;
      assert.ok(paymentId);
      const capture = fake.captures.get(paymentId)!;
      const deliver = async (event_type: string, resource: object) => {
        const body = { id: randomUUID(), event_type, resource };
        assert.deepEqual(await (await post(path, body)).json(), { receipt: "received" }, event_type);
        assert.deepEqual(await (await post(path, body)).json(), { receipt: "duplicate" });
      };
      const seller = { merchant_id: merchantRef };
      await deliver("PAYMENT.CAPTURE.COMPLETED", { ...capture, payee: seller });
      const refunded = await gateway.refund({ paymentId, key: randomUUID(), amount: { currency: "CAD", minor: 100n } },
        { timeoutMs: 1000, retries: 0 });
      assert.ok(refunded.ok);
      const refund = { ...fake.refunds.get(refunded.value.id), payer: seller };
      assert.equal((await post(path, { id: randomUUID(), event_type: "PAYMENT.CAPTURE.REFUNDED",
        resource: { ...refund, payee: { merchant_id: "OTHER" } } })).status, 401);
      await deliver("PAYMENT.CAPTURE.REFUNDED", refund);
      const [credit] = await db.select().from(refunds).where(eq(refunds.orderId, placed.id));
      const ledger = await db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, placed.id));
      assert.ok(credit.writeSeq);
      const [group] = refundGroups([credit], [], [], ledger);
      const [settled] = refundTransactions(group, ledger);
      assert.equal(settled?.providerObjectId, refunded.value.id);
      assert.equal(settled.status, "succeeded");
      assert.ok(settled.writeSeq && settled.writeSeq > credit.writeSeq);
      // Binding a PayPal ID can precede the webhook. An unbooked leg cannot change a prior receipt.
      const pending = { ...credit, status: "pending" as const };
      assert.deepEqual(refundHistoryAt([pending], [], settled.writeSeq, new Date()).rows, []);
      assert.deepEqual(refundHistoryAt([credit], ledger, settled.writeSeq, new Date()).rows, []);
      assert.deepEqual(refundHistoryAt([credit], ledger, settled.writeSeq + 1n, new Date()).rows, [credit]);
      for (const other of [{ merchantAccountId: randomUUID() }, { providerAccountId: randomUUID() }, { providerPaymentId: "other" }]) {
        assert.deepEqual(refundTransactions(group, [{ ...settled, ...other }]), []);
      }
      assert.equal((await db.select().from(orders).where(eq(orders.id, placed.id)))[0].refundedMinor, 100n);
      await deliver("CUSTOMER.DISPUTE.CREATED", { dispute_id: "D-1", dispute_amount: capture.amount,
        disputed_transactions: [{ seller_transaction_id: paymentId, seller }] });
      assert.equal((await db.select().from(disputes).where(eq(disputes.orderId, placed.id))).length, 1);

      // PAYMENT.CAPTURE.REVERSED records the event and flags orders.attention_reason with HTTP 200 (never 503).
      await deliver("PAYMENT.CAPTURE.REVERSED", { ...capture, payee: seller });
      const [reversedOrder] = await db.select().from(orders).where(eq(orders.id, placed.id));
      assert.match(reversedOrder.attentionReason ?? "", /reversed/i);

      // Manual-capture PAYMENT.CAPTURE.COMPLETED missing supplementary_data.related_ids.authorization_id (both with and without order_id) returns 200 via fallback lookup.
      const captureNoAuth = {
        ...capture,
        payee: seller,
        supplementary_data: { related_ids: { order_id: capture.supplementary_data.related_ids.order_id } },
      };
      await deliver("PAYMENT.CAPTURE.COMPLETED", captureNoAuth);
      const captureNoAuthOrOrder = { ...capture, payee: seller, supplementary_data: { related_ids: {} } };
      await deliver("PAYMENT.CAPTURE.COMPLETED", captureNoAuthOrOrder);

      // Webhook-first PAYMENT.CAPTURE.COMPLETED on a shippable checkout defers confirmation to getOrder shipping verification, then racing confirm() replays from DB without calling PayPal.
      await db.update(shops).set({ captureMethod: "automatic" }).where(eq(shops.orgId, orgId));
      const dbGateway = createPayPalGateway(route, new PayPalClient({ ...options, fetch: fake.fetch }), { db });
      const autoDeps = fakeDeps(new FakeStripe(), { paymentsShop: orgId, paypalPrimary: true, paypal: payments.paypal,
        registry: id => paymentGatewayRegistry(id, [dbGateway]) });
      const autoCheckout = testApp(db, autoDeps);
      const autoSession = await withOrg(orgId, () => autoCheckout.request("/checkout/express/session", {
        method: "POST", headers: { origin: "http://store.test", "content-type": "application/json" },
        body: JSON.stringify({
          email, variantId: "12", quantity: 1, wallet: "paypal",
          shippingAddress: { countryCode: "CA", provinceCode: "ON", city: "Toronto", postalCode: "M5V 1A1", address1: "1 Main St" },
        }),
      }));
      assert.equal(autoSession.status, 200);
      const { checkoutId: autoCheckoutId, sessionId: autoSessionId } = await autoSession.json() as { checkoutId: string; sessionId: string };
      fake.approve(autoSessionId);
      // Capture directly at PayPal (simulating capture completed before browser confirm arrives), then deliver webhook FIRST.
      const directCapture = await new PayPalClient({ ...options, fetch: fake.fetch }).captureOrder(autoSessionId, randomUUID(), { timeoutMs: 2000, retries: 0 });
      assert.ok(directCapture.ok);
      const autoCap = directCapture.value.purchase_units[0].payments!.captures![0];
      await deliver("PAYMENT.CAPTURE.COMPLETED", { ...autoCap, payee: seller });

      const [webhookOp] = await db.select().from(providerOperations)
        .where(eq(providerOperations.operationKey, `paypal_confirm_${autoCheckoutId}`));
      assert.equal(webhookOp?.state, "unknown");
      assert.equal(webhookOp?.remoteId, autoCap.id);
      assert.equal(webhookOp?.lastErrorCode, PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING);
      assert.equal((await db.select().from(orders).where(eq(orders.checkoutId, autoCheckoutId))).length, 0);

      await pollPayPalOperations(app.db, dbGateway, new Date(Date.now() + 1_000));
      const [verifiedOp] = await db.select().from(providerOperations)
        .where(eq(providerOperations.operationKey, `paypal_confirm_${autoCheckoutId}`));
      assert.equal(verifiedOp?.state, "confirmed");
      assert.equal((await db.select().from(orders).where(eq(orders.checkoutId, autoCheckoutId))).length, 1);

      const reqsBeforeRace: number = fake.requests.length;
      const racedConfirm = await dbGateway.confirm(
        { key: `paypal_confirm_${autoCheckoutId}`, sessionId: autoSessionId, token: autoSessionId },
        { timeoutMs: 2000, retries: 0 },
      );
      assert.equal(racedConfirm.ok, true, JSON.stringify(racedConfirm.ok ? null : racedConfirm.error));
      assert.equal(racedConfirm.ok && racedConfirm.value.paymentId, autoCap.id);
      assert.equal(fake.requests.length, reqsBeforeRace, "racing confirm() after verified settlement must replay from DB without calling PayPal");
    }
    const event = partner ? revoked : { id: "E2", event_type: "CHECKOUT.ORDER.APPROVED", resource: { id: "ORDER", payee: { merchant_id: merchantRef } } };
    assert.equal((await post(path, event, { "paypal-transmission-sig": "invalid" })).status, 401);
    if (!partner) assert.equal((await post(path, revoked)).status, 401);
    assert.deepEqual(await (await post(path, event)).json(), { receipt: "received" });
    assert.deepEqual(await (await post(partner ? "partner" : path, event)).json(), { receipt: "duplicate" });
    const { rows } = await pool.query("select accepting from base.cm__payment_accounts where id=$1", [account.id]);
    assert.equal(rows[0].accepting, !partner);
    const after = paymentsFromSettings(await loadShopSettings(db, orgId), env, [], orgId);
    assert.equal(Boolean(after.paypal), !partner);
    assert.ok((await after.scheduledRegistry!(db, orgId)).has(merchant.id));
  }
});
