import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkoutDepsFor } from "../checkout/config.ts";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { orders, paymentTransactions, providerOperations, refunds, shops } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { replayScheduledShops } from "../ops/stripe-replay-worker.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { createApp } from "../server.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";

async function braintreeOrderFixture(t: test.TestContext, name: string) {
  const { db, drop } = await testDatabase(name);
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const credentials = {
    merchantId: "bt_refund_merchant",
    merchantAccountId: "bt_refund_cad",
    privateKey: "bt_refund_private",
    publicKey: "bt_refund_public",
    environment: "sandbox" as const,
  };
  const account = await registerPaymentAccount(db, orgId, {
    paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true,
  });
  const child = await registerMerchantAccount(db, orgId, {
    providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD", isDefault: true,
  });
  await db.update(shops)
    .set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id })
    .where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
  const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
  const settings = { ...settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree" }), braintree: credentials };
  const payments = paymentsFromSettings(settings, {}, [gateway], orgId);
  const deps = { ...checkoutDepsFor({}, settings, payments), paymentsShop: orgId };
  const app = await createApp(db, deps);
  const ownerKey = testKey("bt-refund-owner");
  await seedKey(db, orgId, ownerKey);

  async function placeOrder(settleInBraintree: boolean) {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 1 }], [], "buyer@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const path = `/checkouts/cn/${cart.token}`;
    const pageRes = await app.request(`${path}?key=${cart.key}`);
    const page = await pageRes.text();
    assert.equal(pageRes.status, 200, page.slice(0, 400));
    const attr = (field: string) => new RegExp(`data-${field}="([^"]+)"`).exec(page)![1];
    const body = { key: cart.key, sessionId: attr("session-id"), revision: attr("revision") };
    const confirmRes = await app.request(`${path}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ ...body, email: "buyer@example.org", nonce: fake.nonce("card") }),
    });
    assert.equal(confirmRes.status, 200, await confirmRes.text());
    const tx = [...fake.transactions.values()].at(-1)!;
    if (settleInBraintree) fake.settle(tx.id);
    const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.providerPaymentId, tx.id)));
    assert.ok(order, "Braintree order should be placed");
    assert.equal(order.paymentProvider, "braintree");
    assert.equal(order.financialStatus, "paid");
    return { order, tx };
  }

  async function postRefund(orderId: string, body: Record<string, unknown>, idempotencyKey = randomUUID()) {
    const res = await app.request(`/admin/v1/orgs/${orgId}/orders/${orderId}/refunds`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerKey}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, any> };
  }

  async function deliverCreditSettlement(creditId: string) {
    const credit = fake.transactions.get(creditId)!;
    assert.ok(credit, `missing credit transaction ${creditId}`);
    fake.settle(creditId);
    const xml = `<notification><timestamp type="datetime">${new Date().toISOString()}</timestamp><kind>transaction_settled</kind>
      <subject><transaction><id>${credit.id}</id><type>credit</type><refunded-transaction-id>${credit.refundedTransactionId}</refunded-transaction-id>
      <merchant-account-id>${credentials.merchantAccountId}</merchant-account-id>
      <currency-iso-code>${credit.currencyIsoCode}</currency-iso-code><amount>${credit.amount}</amount></transaction></subject></notification>`;
    const res = await withOrg(orgId, () => withShopSettings(orgId, settings, () =>
      app.request(`/webhooks/payments/braintree/${orgId}`, {
        method: "POST",
        body: new URLSearchParams(fake.signWebhook(xml, credentials.publicKey, credentials.privateKey)),
      })));
    assert.equal(res.status, 200);
    assert.equal((await replayScheduledShops(db)).processed, 1);
  }

  return { db, orgId, fake, placeOrder, postRefund, deliverCreditSettlement };
}

test("governed refunds on Braintree orders: full sync refund, partial refunds, idempotent retry and settlement", async (t) => {
  const { db, orgId, fake, placeOrder, postRefund, deliverCreditSettlement } = await braintreeOrderFixture(t, "refund_bt");

  // 1. Full refund on an unsettled (submitted_for_settlement) Braintree sale -> voided synchronously to "succeeded".
  const { order: unsettledOrder, tx: unsettledTx } = await placeOrder(false);
  const fullKey = randomUUID();
  const full = await postRefund(unsettledOrder.id, { amountMinor: Number(unsettledOrder.capturedMinor), reason: "Customer cancelled" }, fullKey);
  assert.equal(full.status, 201, JSON.stringify(full.json));
  assert.equal(full.json.refund.status, "succeeded");
  assert.equal(full.json.refund.id, unsettledTx.id);
  assert.deepEqual(full.json.allocation, [{ tender: "braintree", amountMinor: String(unsettledOrder.capturedMinor) }]);

  const [refundedFull] = await db.select().from(orders).where(eq(orders.id, unsettledOrder.id));
  assert.equal(refundedFull.financialStatus, "refunded");
  assert.equal(refundedFull.refundedMinor, unsettledOrder.capturedMinor);
  const fullTxRows = await db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orderId, unsettledOrder.id), eq(paymentTransactions.kind, "refund")));
  assert.deepEqual(fullTxRows.map(r => [r.provider, r.status, r.amountMinor]), [["braintree", "succeeded", unsettledOrder.capturedMinor]]);

  // Idempotent retry on full refund returns the exact same 201 without creating another Braintree operation.
  const fullRetry = await postRefund(unsettledOrder.id, { amountMinor: Number(unsettledOrder.capturedMinor), reason: "Customer cancelled" }, fullKey);
  assert.equal(fullRetry.status, 201);
  assert.deepEqual(fullRetry.json, full.json);

  // 2. Settled Braintree sale: partial refund -> idempotent retry -> second partial refund -> over-refund 409 -> webhook settlements.
  const { order: settledOrder, tx: settledTx } = await placeOrder(true);
  const total = Number(settledOrder.capturedMinor);
  const part1 = 1000;
  const part2 = total - part1;
  assert.ok(part2 > 0);

  const key1 = randomUUID();
  const first = await postRefund(settledOrder.id, { amountMinor: part1, reason: "Partial refund 1" }, key1);
  assert.equal(first.status, 201, JSON.stringify(first.json));
  assert.equal(first.json.refund.status, "pending");
  assert.ok(first.json.refund.id && first.json.refund.id !== settledTx.id);
  assert.deepEqual(first.json.allocation, [{ tender: "braintree", amountMinor: String(part1) }]);

  const creditsAfterFirst = () => [...fake.transactions.values()].filter(tx => tx.refundedTransactionId === settledTx.id);
  assert.equal(creditsAfterFirst().length, 1);

  // Idempotent retry with the same key returns identical result and issues NO second Braintree refund.
  const retry1 = await postRefund(settledOrder.id, { amountMinor: part1, reason: "Partial refund 1" }, key1);
  assert.equal(retry1.status, 201);
  assert.deepEqual(retry1.json, first.json);
  assert.equal(creditsAfterFirst().length, 1);

  // Second partial refund for the exact remaining balance succeeds.
  const key2 = randomUUID();
  const second = await postRefund(settledOrder.id, { amountMinor: part2, reason: "Partial refund 2" }, key2);
  assert.equal(second.status, 201, JSON.stringify(second.json));
  assert.equal(second.json.refund.status, "pending");
  assert.notEqual(second.json.refund.id, first.json.refund.id);
  assert.deepEqual(second.json.allocation, [{ tender: "braintree", amountMinor: String(part2) }]);
  assert.equal(creditsAfterFirst().length, 2);

  // Attempting to refund 1 more minor unit is rejected with 409 because pending refunds already claim the full captured balance.
  const over = await postRefund(settledOrder.id, { amountMinor: 1, reason: "Over refund" });
  assert.equal(over.status, 409, JSON.stringify(over.json));
  assert.equal(creditsAfterFirst().length, 2);

  // Verify cm__provider_operations persisted both refund operations idempotently and cm__refunds bound providerRefundId.
  const opRows = await db.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.paymentProvider, "braintree"), eq(providerOperations.operation, "refund")));
  assert.equal(opRows.length, 3, "full void refund + 2 partial credit refunds recorded in cm__provider_operations");
  assert.ok(opRows.every(op => op.state === "confirmed" && Boolean(op.remoteId)));

  const refundRows = await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, settledOrder.id)));
  assert.equal(refundRows.length, 2);
  assert.deepEqual(new Set(refundRows.map(r => r.providerRefundId)), new Set([first.json.refund.id, second.json.refund.id]));

  // Settle credit 1 via Braintree webhook -> partially_refunded; settle credit 2 -> refunded.
  await deliverCreditSettlement(first.json.refund.id);
  const [afterFirstSettle] = await db.select().from(orders).where(eq(orders.id, settledOrder.id));
  assert.equal(afterFirstSettle.financialStatus, "partially_refunded");
  assert.equal(afterFirstSettle.refundedMinor, BigInt(part1));

  await deliverCreditSettlement(second.json.refund.id);
  const [afterSecondSettle] = await db.select().from(orders).where(eq(orders.id, settledOrder.id));
  assert.equal(afterSecondSettle.financialStatus, "refunded");
  assert.equal(afterSecondSettle.refundedMinor, settledOrder.capturedMinor);
});
