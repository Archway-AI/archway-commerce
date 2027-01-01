import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkoutDepsFor } from "../checkout/config.ts";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import {
  checkouts, giftCards, inventoryLevels, orderGiftCards, orderLines, orders, outbox, paymentSnapshots, paymentTransactions,
  products, providerOperations, refundPlans, refunds, shops, variants,
} from "../db/schema.ts";
import { issueGiftCard } from "../giftcards/store.ts";
import { postGiftEntry } from "../giftcards/tender.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { replayScheduledShops } from "../ops/stripe-replay-worker.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { braintreeGateway, resolveAmbiguousBraintreeRefund } from "../payments/braintree-adapter.ts";
import {
  BRAINTREE_AMBIGUOUS_REFUND_ERROR,
  braintreeAmbiguousCandidatesSnapshotId,
  braintreeManualResolutionSnapshotId,
  braintreeRefundOrderId,
  digest,
} from "../payments/braintree-operations.ts";
import { pollBraintreeTransactions } from "../payments/braintree-poller.ts";
import {
  LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
  lateCreditFindingSnapshotId,
  settleDirectRefund,
} from "../payments/braintree-settlement.ts";
import { listPaymentReconciliationItems } from "../payments/reconciliation-api.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { FakePayPal } from "../payments/fake-paypal.ts";
import { createPayPalGateway, RECONCILED_REFUND_PENDING_ERROR } from "../payments/paypal-adapter.ts";
import { PayPalClient } from "../payments/paypal-client.ts";
import { createApp } from "../server.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { checkRequestedTenders } from "./refund-calc.ts";
import { applyPendingRestockInTx } from "./refund-restock.ts";

async function braintreeOrderFixture(t: test.TestContext, name: string) {
  const { db, drop } = await testDatabase(name);
  t.after(drop);
  const shop = await seedShop(db, { stockA: 10, stockB: 10 });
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

  async function placeOrder(settleInBraintree: boolean, items: { variant: { gid: string }; quantity: number }[] = [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 1 }]) {
    const cart = await newCart(shop, items, [], "buyer@example.org",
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
    return {
      status: res.status,
      json: await res.json() as { refund: { status: string; id: string }; allocation?: { tender: string; amountMinor: string }[]; error?: string },
    };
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

  return { db, shop, orgId, route, fake, gateway, app, ownerKey, placeOrder, postRefund, deliverCreditSettlement };
}

test("governed refunds on Braintree orders: full sync refund, partial refunds, idempotent retry and settlement", async (t) => {
  const { db, app, orgId, ownerKey, fake, placeOrder, postRefund, deliverCreditSettlement } = await braintreeOrderFixture(t, "refund_bt");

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

  // GET /admin/v1/orgs/:orgId/orders/:id exposes providerRefundId on every refund row.
  const orderDetailRes = await app.request(`/admin/v1/orgs/${orgId}/orders/${settledOrder.id}`, {
    headers: { authorization: `Bearer ${ownerKey}` },
  });
  assert.equal(orderDetailRes.status, 200);
  const orderDetail = await orderDetailRes.json() as { refunds: { id: string; providerRefundId: string | null }[] };
  assert.equal(orderDetail.refunds.length, 2);
  assert.deepEqual(new Set(orderDetail.refunds.map(r => r.providerRefundId)), new Set([first.json.refund.id, second.json.refund.id]));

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

test("suggestedTransactions echo works for Braintree and checkRequestedTenders accepts all direct gateways", async (t) => {
  const { db, app, orgId, ownerKey, placeOrder, postRefund } = await braintreeOrderFixture(t, "refund_bt_echo");
  const { order } = await placeOrder(false);
  const lines = await db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));

  const suggestRes = await app.request(`/admin/v1/orgs/${orgId}/orders/${order.id}/refunds/suggest`, {
    method: "POST",
    headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      refundLineItems: lines.map(l => ({ lineItemId: l.id, quantity: l.quantity, restockType: "NO_RESTOCK" })),
      shipping: { fullRefund: true },
    }),
  });
  const suggestText = await suggestRes.text();
  assert.equal(suggestRes.status, 200, suggestText);
  const suggested = JSON.parse(suggestText) as {
    suggestedRefund: { suggestedTransactions: { gateway: string; parentTransactionId: string | null; amountMinor: string }[] };
  };
  const txs = suggested.suggestedRefund.suggestedTransactions;
  assert.equal(txs.length, 1);
  assert.equal(txs[0].gateway, "braintree");

  // Echoing suggestedTransactions directly back into POST /refunds must succeed (201), never 400.
  const echoed = await postRefund(order.id, {
    refundLineItems: lines.map(l => ({ lineItemId: l.id, quantity: l.quantity, restockType: "NO_RESTOCK" })),
    shipping: { fullRefund: true },
    transactions: txs.map(tx => ({
      gateway: tx.gateway,
      parentId: tx.parentTransactionId ?? undefined,
      amountMinor: Number(tx.amountMinor),
    })),
    note: "Echo suggested transactions",
  });
  assert.equal(echoed.status, 201, JSON.stringify(echoed.json));
  assert.equal(echoed.json.refund.status, "succeeded");

  // Direct checkRequestedTenders accepts braintree, adyen, nmi, authorizenet and rejects unknown gateways.
  for (const gw of ["braintree", "adyen", "nmi", "authorizenet"] as const) {
    assert.doesNotThrow(() => checkRequestedTenders(
      [{ gateway: gw, amountMinor: 500 }],
      [{ kind: "REFUND", gateway: gw, parentTransactionId: null, amountMinor: "500", maximumRefundableMinor: "500" }],
      "CAD",
    ));
  }
  assert.throws(() => checkRequestedTenders(
    [{ gateway: "bogus", amountMinor: 500 }],
    [{ kind: "REFUND", gateway: "braintree", parentTransactionId: null, amountMinor: "500", maximumRefundableMinor: "500" }],
    "CAD",
  ), /must be one of/);
});

test("Braintree poller settles submitted refunds without webhook, executes restock, disables refunded product cards, and handles settlement_declined", async (t) => {
  const { db, shop, orgId, route, fake, gateway, placeOrder, postRefund } = await braintreeOrderFixture(t, "refund_bt_poll");

  // Create a dedicated gift-card product so shop.A stays a normal tracked physical item for CANCEL restock testing.
  const gcProductId = randomUUIDv7();
  const gcVariantId = randomUUIDv7();
  await db.insert(products).values({ orgId, id: gcProductId, legacyId: 200n, handle: "gc", title: "Gift Card", isGiftCard: true });
  await db.insert(variants).values({
    orgId, id: gcVariantId, legacyId: 201n, productId: gcProductId, title: "CAD 10",
    position: 1, priceMinor: 1000n, currency: "CAD", inventoryTracked: false, requiresShipping: false,
  });
  const gcVariant = { id: gcVariantId, gid: "gid://shopify/ProductVariant/201" };
  const mixedItems = [{ variant: shop.A, quantity: 1 }, { variant: gcVariant, quantity: 1 }];

  // 1. Immediate sync void refund on unsettled Braintree order disables refunded gift-card product immediately.
  const { order: syncOrder } = await placeOrder(false, mixedItems);
  const [syncIssued] = await db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, orgId), eq(orderGiftCards.orderId, syncOrder.id)));
  assert.ok(syncIssued, "gift-card product should be issued on paid Braintree order");
  const syncRefund = await postRefund(syncOrder.id, { amountMinor: Number(syncOrder.capturedMinor), note: "Immediate void" });
  assert.equal(syncRefund.status, 201, JSON.stringify(syncRefund.json));
  assert.equal(syncRefund.json.refund.status, "succeeded");
  const [disabledAfterSync] = await db.select().from(giftCards).where(eq(giftCards.id, syncIssued.giftCardId));
  assert.equal(disabledAfterSync.status, "disabled", "immediate gateway refund must disable refunded gift-card product");

  // 2. Settled Braintree order -> partial line refund with CANCEL restock -> pending until poller settles credit.
  const { order: settledOrder } = await placeOrder(true, mixedItems);
  const lines = await db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, settledOrder.id)));
  const lineA = lines.find(l => l.variantId === shop.A.id)!;
  const lineGc = lines.find(l => l.variantId === gcVariant.id)!;
  assert.ok(lineA && lineGc);
  const [asyncIssued] = await db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, orgId), eq(orderGiftCards.orderId, settledOrder.id)));
  assert.ok(asyncIssued);

  const [levelABefore] = await db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, shop.A.id)));
  const committedBefore = levelABefore.committed;

  const refundKey1 = randomUUID();
  const pendingRes = await postRefund(settledOrder.id, {
    refundLineItems: [
      { lineItemId: lineA.id, quantity: 1, restockType: "CANCEL" },
      { lineItemId: lineGc.id, quantity: 1, restockType: "NO_RESTOCK" },
    ],
  }, refundKey1);
  assert.equal(pendingRes.status, 201, JSON.stringify(pendingRes.json));
  assert.equal(pendingRes.json.refund.status, "pending");
  const creditId = pendingRes.json.refund.id as string;

  // nextDueAt must be populated on the Braintree refund op so the poller picks it up.
  const [opBefore] = await db.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operation, "refund"), eq(providerOperations.remoteId, creditId)));
  assert.ok(opBefore.nextDueAt, "Braintree refund operation must schedule nextDueAt for polling");

  // findOperation("refund") reports "pending" while submitted_for_settlement.
  const pendingLookup = await gateway.findOperation(opBefore.operationKey, { timeoutMs: 2000, retries: 0 });
  assert.equal(pendingLookup.ok, true);
  assert.ok(pendingLookup.ok && pendingLookup.value && "status" in pendingLookup.value && pendingLookup.value.status === "pending");

  // Settle in FakeBraintree WITHOUT delivering any webhook; poller must settle, restock, disable gift-card product, and clear nextDueAt.
  fake.settle(creditId);
  const polled = await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 60_000));
  assert.ok(polled >= 1);

  const [afterPollOrder] = await db.select().from(orders).where(eq(orders.id, settledOrder.id));
  assert.ok(afterPollOrder.refundedMinor > 0n);
  const [levelAAfter] = await db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, shop.A.id)));
  assert.equal(levelAAfter.committed, committedBefore - 1, "poller settlement must release CANCEL-restock committed stock");
  const [disabledAfterPoll] = await db.select().from(giftCards).where(eq(giftCards.id, asyncIssued.giftCardId));
  assert.equal(disabledAfterPoll.status, "disabled", "poller settlement must disable refunded gift-card product");
  const [opAfter] = await db.select().from(providerOperations).where(eq(providerOperations.operationKey, opBefore.operationKey));
  assert.equal(opAfter.nextDueAt, null, "poller must clear nextDueAt once refund settles");

  // 3. Broadened unbound-reservation guard: a Braintree webhook cannot create a duplicate cm__refunds row while a pending reservation has providerRefundId=null.
  const { order: guardOrder, tx: guardTx } = await placeOrder(true);
  await db.insert(refunds).values({
    orgId, id: randomUUID(), orderId: guardOrder.id, amountMinor: 500n, status: "pending",
    paymentProvider: "braintree", providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
    providerPaymentId: guardTx.id, providerRefundId: null, createdAt: new Date(),
  });
  await assert.rejects(
    withTx(db, tx => settleDirectRefund(tx, {
      kind: "refund", route, version: 1, eventId: randomUUID(), occurredAt: new Date().toISOString(),
      providerPaymentId: guardTx.id, providerRefundId: "bt_credit_race",
      refund: { id: "bt_credit_race", paymentId: guardTx.id, amount: { minor: 500n, currency: "CAD" }, status: "succeeded" },
    }, new Date()), { orgId }),
    /awaiting request binding/,
  );

  // 4. Settlement-declined refund on CANCEL-restock line marks refund failed, flags order attention, and refreshes fulfillment state.
  const { order: declinedOrder } = await placeOrder(true);
  const decLines = await db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, declinedOrder.id)));
  const decLineA = decLines.find(l => l.variantId === shop.A.id)!;
  const decRes = await postRefund(declinedOrder.id, {
    refundLineItems: [{ lineItemId: decLineA.id, quantity: 1, restockType: "CANCEL" }],
  });
  assert.equal(decRes.status, 201, JSON.stringify(decRes.json));
  const decCreditId = decRes.json.refund.id as string;
  fake.transactions.get(decCreditId)!.status = "settlement_declined";
  await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 60_000));
  const [decRefundRow] = await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.providerRefundId, decCreditId)));
  assert.equal(decRefundRow.status, "failed");
  const [decOrderAfter] = await db.select().from(orders).where(eq(orders.id, declinedOrder.id));
  assert.match(decOrderAfter.attentionReason ?? "", /settlement declined/);
});

test("applyPendingRestockInTx waits for all non-Stripe payment-gateway legs before restocking", async (t) => {
  const { db, shop, orgId, route, placeOrder } = await braintreeOrderFixture(t, "refund_bt_multileg");
  const { order, tx } = await placeOrder(true);
  const [lineA] = await db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, shop.A.id)));
  const [levelBefore] = await db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, shop.A.id)));

  const leg1Id = randomUUID();
  const leg2Id = randomUUID();
  await db.insert(refunds).values([
    {
      orgId, id: leg1Id, orderId: order.id, amountMinor: 500n, status: "succeeded",
      paymentProvider: "braintree", providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
      providerPaymentId: tx.id, providerRefundId: "bt_leg_1", createdAt: new Date(),
    },
    {
      orgId, id: leg2Id, orderId: order.id, amountMinor: 500n, status: "pending",
      paymentProvider: "braintree", providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
      providerPaymentId: tx.id, providerRefundId: "bt_leg_2", createdAt: new Date(),
    },
  ]);
  await db.insert(refundPlans).values({
    orgId, requestId: leg1Id, orderId: order.id, committedMinor: 0n, stripeMinor: 1000n,
    paymentProvider: "braintree", providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
    providerMinor: 1000n,
    result: { allocation: [{ tender: "braintree", amountMinor: "500" }, { tender: "braintree", amountMinor: "500", refundId: leg2Id }] },
    restocked: false,
    restockPlan: [{ orderLineId: lineA.id, quantity: 1, restockType: "CANCEL", locationId: null }],
  });

  // Leg 1 succeeded while leg 2 is still pending -> MUST NOT restock yet!
  await withTx(db, async txx => {
    const [locked] = await txx.select().from(orders).where(eq(orders.id, order.id)).for("update");
    await applyPendingRestockInTx(txx, orgId, locked, leg1Id, new Date());
  }, { orgId });
  const [planMid] = await db.select().from(refundPlans).where(eq(refundPlans.requestId, leg1Id));
  assert.equal(planMid.restocked, false, "multi-leg braintree refund must not restock while leg 2 is pending");
  const [levelMid] = await db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, shop.A.id)));
  assert.equal(levelMid.committed, levelBefore.committed);

  // Now leg 2 settles to succeeded -> restock executes!
  await db.update(refunds).set({ status: "succeeded" }).where(eq(refunds.id, leg2Id));
  await withTx(db, async txx => {
    const [locked] = await txx.select().from(orders).where(eq(orders.id, order.id)).for("update");
    await applyPendingRestockInTx(txx, orgId, locked, leg2Id, new Date());
  }, { orgId });
  const [planDone] = await db.select().from(refundPlans).where(eq(refundPlans.requestId, leg1Id));
  assert.equal(planDone.restocked, true);
  const [levelAfter] = await db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, shop.A.id)));
  assert.equal(levelAfter.committed, levelBefore.committed - 1);
});

test("PayPal governed refunds: 429 stays retryable, findOperation reconciles >5h retries, and declined split refunds queue refunds/create for gift-card share", async (t) => {
  const { db, drop } = await testDatabase("refund_pp_resilience");
  t.after(drop);
  const shop = await seedShop(db);
  const { orgId } = shop;
  const account = await registerPaymentAccount(db, orgId, {
    paymentProvider: "paypal", merchantRef: "PP_REFUND_SELLER", live: false, accepting: true,
  });
  const child = await registerMerchantAccount(db, orgId, {
    providerAccountId: account.id, externalRef: "PP_REFUND_SELLER", currency: "CAD", isDefault: true,
  });
  await db.update(shops)
    .set({ defaultPaymentProvider: "paypal", defaultPaymentAccountId: account.id })
    .where(eq(shops.orgId, orgId));
  const route = { paymentProvider: "paypal" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
  const fake = new FakePayPal(Date.now);
  const gateway = createPayPalGateway(
    route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", fetch: fake.fetch, now: Date.now }),
    { db, now: Date.now },
  );
  const settings = settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "paypal" });
  const payments = paymentsFromSettings(settings, {}, [gateway], orgId);
  const deps = { ...checkoutDepsFor({}, settings, payments), paymentsShop: orgId };
  const app = await createApp(db, deps);
  const ownerKey = testKey("pp-refund-owner");
  await seedKey(db, orgId, ownerKey);

  async function placePayPalOrder(withGiftCardMinor = 0n) {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "buyer@example.org",
      { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" });
    const session = await gateway.createSession({
      key: `pp-sess-${randomUUID()}`, checkoutId: randomUUID(), snapshotId: "s", method: "paypal",
      capture: "auto", amount: { currency: "CAD", minor: 2500n - withGiftCardMinor }, returnUrl: "https://shop.example/return",
    }, { timeoutMs: 2000, retries: 0 });
    assert.ok(session.ok);
    fake.approve(session.value.id);
    const paid = await gateway.confirm({ key: `pp-conf-${randomUUID()}`, sessionId: session.value.id, token: session.value.id }, { timeoutMs: 2000, retries: 0 });
    assert.ok(paid.ok && paid.value.paymentId && paid.value.chargeId);
    const orderId = randomUUID();
    const orderNum = Math.floor(Math.random() * 900_000) + 1000;
    const now = new Date();
    await db.insert(orders).values({
      orgId, id: orderId, legacyId: BigInt(orderNum), number: orderNum, displayName: `#${orderNum}`, status: "open",
      financialStatus: "paid", fulfillmentStatus: "unfulfilled", currency: "CAD",
      subtotalMinor: 2500n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 2500n,
      capturedMinor: 2500n, refundedMinor: 0n,
      paymentProvider: "paypal", providerAccountId: account.id, merchantAccountId: child.id,
      providerSessionId: session.value.id, providerPaymentId: paid.value.paymentId, providerChargeId: paid.value.chargeId,
      providerAmountTotalMinor: 2500n - withGiftCardMinor, email: "buyer@example.org", placedAt: now, createdAt: now, updatedAt: now,
    });
    await db.insert(paymentTransactions).values({
      orgId, id: randomUUID(), orderId, provider: "paypal", providerAccountId: account.id, merchantAccountId: child.id,
      providerPaymentId: paid.value.paymentId, providerChargeId: paid.value.chargeId, providerObjectId: paid.value.paymentId,
      kind: "sale", status: "succeeded", amountMinor: 2500n - withGiftCardMinor, currency: "CAD", providerCurrency: "CAD",
      providerEventId: `sale:${orderId}`, createdAt: now,
    });
    if (withGiftCardMinor > 0n) {
      const issued = await withTx(db, async tx => {
        const res = await issueGiftCard(tx, orgId, {
          initialMinor: Number(withGiftCardMinor), currency: "CAD", codeSha256: null, lastCharacters: "1234", expiresAt: null, note: "test",
        }, "admin", randomUUID());
        await postGiftEntry(tx, res.card, "pending", -withGiftCardMinor, "checkout", orderId);
        return res;
      }, { orgId });
      await db.insert(paymentTransactions).values({
        orgId, id: randomUUID(), orderId, provider: "gift_card", giftCardId: issued.card.id,
        kind: "sale", status: "succeeded", amountMinor: withGiftCardMinor, currency: "CAD",
        stripeObjectId: issued.card.id, providerEventId: `gc:${orderId}`, createdAt: now,
      });
    }
    return { orderId, captureId: paid.value.chargeId, cartId: cart.id };
  }

  async function postRefund(orderId: string, body: Record<string, unknown>, idempotencyKey = randomUUID()) {
    const res = await app.request(`/admin/v1/orgs/${orgId}/orders/${orderId}/refunds`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      json: await res.json() as { refund: { status: string; id: string }; allocation?: { tender: string; amountMinor: string }[]; error?: string },
    };
  }

  // 1. PayPal HTTP 429 (retryable, outcome: "unsent") must return 502 and stay retryable — NOT permanently 409 failed!
  const { orderId: rateOrderId } = await placePayPalOrder();
  const rateKey = randomUUID();
  fake.fault("429", /\/refund$/);
  const first429 = await postRefund(rateOrderId, { amountMinor: 500, reason: "Rate-limited refund" }, rateKey);
  assert.equal(first429.status, 502, JSON.stringify(first429.json));
  const [stillPending] = await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, rateOrderId)));
  assert.equal(stillPending.status, "pending", "HTTP 429 must keep refund row pending, not failed");

  const retried429 = await postRefund(rateOrderId, { amountMinor: 500, reason: "Rate-limited refund" }, rateKey);
  assert.equal(retried429.status, 201, JSON.stringify(retried429.json));
  assert.equal(retried429.json.refund.status, "succeeded");

  // 2. Timeout after PayPal created the refund, even >5 hours later -> retry reconciles via findOperation() without double-refunding!
  const { orderId: timeoutOrderId, captureId: timeoutCapId } = await placePayPalOrder();
  const timeoutKey = randomUUID();
  fake.fault("timeout", /\/refund$/);
  const timedOut = await postRefund(timeoutOrderId, { amountMinor: 700, reason: "Timed out refund" }, timeoutKey);
  assert.equal(timedOut.status, 502, JSON.stringify(timedOut.json));
  assert.equal([...fake.refunds.values()].filter(r => r.supplementary_data.related_ids.capture_id === timeoutCapId).length, 1);

  // Age cm__refunds.createdAt past 5 hours so the old guard would have blocked without findOperation().
  await db.update(refunds).set({ createdAt: new Date(Date.now() - 6 * 3600_000) })
    .where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, timeoutOrderId)));

  const reconciled = await postRefund(timeoutOrderId, { amountMinor: 700, reason: "Timed out refund" }, timeoutKey);
  assert.equal(reconciled.status, 201, JSON.stringify(reconciled.json));
  assert.equal(reconciled.json.refund.status, "succeeded");
  assert.equal([...fake.refunds.values()].filter(r => r.supplementary_data.related_ids.capture_id === timeoutCapId).length, 1,
    "reconciliation via findOperation must not create a second remote refund");

  // 3. Split gift-card + PayPal refund where PayPal declines -> queues refunds/create for the gift-card share ONLY.
  const { orderId: splitOrderId, captureId: splitCapId } = await placePayPalOrder(1000n);
  // Make PayPal reject the refund with 422 REFUND_AMOUNT_EXCEEDED by draining the capture remotely first.
  const drained = await gateway.refund({ key: randomUUID(), paymentId: splitCapId, amount: { currency: "CAD", minor: 1500n } }, { timeoutMs: 2000, retries: 0 });
  assert.ok(drained.ok);
  await db.delete(outbox).where(eq(outbox.orgId, orgId));

  const declinedSplit = await postRefund(splitOrderId, { amountMinor: 1500, reason: "Split refund decline" });
  assert.equal(declinedSplit.status, 409, JSON.stringify(declinedSplit.json));
  assert.match(String(declinedSplit.json.error ?? ""), /PayPal declined/i);
  const queued = await db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "refunds/create")));
  assert.equal(queued.length, 1, "declined split PayPal refund must queue refunds/create for returned gift-card share");
  assert.equal((queued[0].payload as { amountMinor: string }).amountMinor, "1000", "refunds/create must report only the returned gift-card share");

  // 4. 100%-PayPal refund that declines queues ZERO refunds/create events.
  const { orderId: pureDeclineOrderId, captureId: pureCapId } = await placePayPalOrder(0n);
  assert.ok((await gateway.refund({ key: randomUUID(), paymentId: pureCapId, amount: { currency: "CAD", minor: 2500n } }, { timeoutMs: 2000, retries: 0 })).ok);
  await db.delete(outbox).where(eq(outbox.orgId, orgId));
  const declinedPure = await postRefund(pureDeclineOrderId, { amountMinor: 500, reason: "Pure decline" });
  assert.equal(declinedPure.status, 409, JSON.stringify(declinedPure.json));
  const queuedPure = await db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "refunds/create")));
  assert.equal(queuedPure.length, 0, "100% declined gateway refund must not queue refunds/create");
});

test("P1-2 PG18: Braintree lost-response settled refund recovers via correlation tag, excludes claimed siblings, and resolves ambiguous refunds via audited manual resolution", async (t) => {
  const { db, orgId, fake, gateway, placeOrder, postRefund } = await braintreeOrderFixture(t, "refund_bt_p12");

  // 1. Crash between Braintree accepting a settled refund and Archway persisting the returned ID -> recovered via deterministic correlation tag!
  const { order: order1, tx: tx1 } = await placeOrder(true);
  const lostKey1 = randomUUID();
  fake.loseNextResponse = true;
  const crashed1 = await postRefund(order1.id, { amountMinor: 1000, reason: "Lost response refund" }, lostKey1);
  assert.equal(crashed1.status, 502, JSON.stringify(crashed1.json));

  const creditsOnTx1 = () => [...fake.transactions.values()].filter(c => c.refundedTransactionId === tx1.id);
  assert.equal(creditsOnTx1().length, 1, "Braintree accepted the refund before response was lost");
  const lostCredit1 = creditsOnTx1()[0];
  assert.ok(fake.transactions.get(tx1.id)?.refundIds?.includes(lostCredit1.id));
  // Verify operation is unknown with remoteId=null and cm__refunds has providerRefundId=null before recovery.
  const [op1Before] = await db.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, orgId),
    eq(providerOperations.operation, "refund"),
  ));
  assert.equal(op1Before.state, "unknown");
  assert.equal(op1Before.remoteId, null);
  assert.equal(lostCredit1.orderId, braintreeRefundOrderId(op1Before.operationKey));

  // Retry with the same Idempotency-Key -> findOperation recovers exact lost child via correlation tag without double-refunding!
  const recovered1 = await postRefund(order1.id, { amountMinor: 1000, reason: "Lost response refund" }, lostKey1);
  assert.equal(recovered1.status, 201, JSON.stringify(recovered1.json));
  assert.equal(recovered1.json.refund.id, lostCredit1.id);
  assert.equal(creditsOnTx1().length, 1, "recovery must NOT submit a second Braintree refund");

  // 2. Parent with an already-claimed equal-amount sibling refund -> excludes claimed ID and recovers the exact lost refund via poller!
  const { order: order2, tx: tx2 } = await placeOrder(true);
  const firstSibling = await postRefund(order2.id, { amountMinor: 500, reason: "First partial" });
  assert.equal(firstSibling.status, 201, JSON.stringify(firstSibling.json));
  const sibling1Id = firstSibling.json.refund.id;

  const secondKey = randomUUID();
  fake.loseNextResponse = true;
  const crashed2 = await postRefund(order2.id, { amountMinor: 500, reason: "Second equal partial lost" }, secondKey);
  assert.equal(crashed2.status, 502, JSON.stringify(crashed2.json));
  const creditsOnTx2 = [...fake.transactions.values()].filter(c => c.refundedTransactionId === tx2.id);
  assert.equal(creditsOnTx2.length, 2);
  const lostCredit2 = creditsOnTx2.find(c => c.id !== sibling1Id)!;
  assert.ok(lostCredit2);

  // Poller recovers lostCredit2 without any HTTP retry, binds cm__refunds.providerRefundId, and settles once Braintree settles both!
  fake.settle(sibling1Id);
  fake.settle(lostCredit2.id);
  await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 60_000));
  const order2Refunds = await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order2.id)));
  assert.equal(order2Refunds.length, 2);
  assert.deepEqual(new Set(order2Refunds.map(r => r.providerRefundId)), new Set([sibling1Id, lostCredit2.id]));
  assert.ok(order2Refunds.every(r => r.status === "succeeded"));
  const [order2After] = await db.select().from(orders).where(eq(orders.id, order2.id));
  assert.equal(order2After.refundedMinor, 1000n);

  const { order: order3, tx: tx3 } = await placeOrder(true);
  const taggedKey3 = randomUUID();
  fake.timeoutNext = true;
  const failed3 = await postRefund(order3.id, { amountMinor: 600, reason: "Tagged refund dropped" }, taggedKey3);
  assert.equal(failed3.status, 502);
  const [taggedRefundRow3] = await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order3.id)));
  const [taggedOp3] = await db.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, orgId),
    eq(providerOperations.operationKey, taggedRefundRow3.id),
  ));
  assert.equal(taggedOp3.state, "unknown");
  assert.equal(taggedOp3.remoteId, null);

  const extMerchantRes = await fake.transaction.refund(tx3.id, "6.00");
  assert.equal(extMerchantRes.success, true);
  const extMerchantChild = extMerchantRes.transaction!;
  extMerchantChild.orderId = tx3.orderId;
  fake.settle(extMerchantChild.id);

  await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 60_000));
  const [order3After] = await db.select().from(orders).where(eq(orders.id, order3.id));
  assert.equal(order3After.refundedMinor, 0n, "tagged operation must NEVER silently adopt an untagged external refund");
  assert.match(order3After.attentionReason ?? "", /requires manual review/i);
  const [taggedOp3Parked] = await db.select().from(providerOperations).where(eq(providerOperations.operationKey, taggedOp3.operationKey));
  assert.equal(taggedOp3Parked.state, "unknown");
  assert.equal(taggedOp3Parked.remoteId, null);
  assert.equal(taggedOp3Parked.lastErrorCode, BRAINTREE_AMBIGUOUS_REFUND_ERROR);
  assert.equal(taggedOp3Parked.nextDueAt, null);
  const [candSnap3] = await db.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, orgId),
    eq(paymentSnapshots.id, braintreeAmbiguousCandidatesSnapshotId(taggedOp3.requestDigest)),
  ));
  assert.ok(candSnap3, "ambiguous candidates must be persisted for operator review");
  assert.deepEqual(((candSnap3.money as { candidates: { id: string }[] }).candidates).map(c => c.id), [extMerchantChild.id]);

  const { order: order3Legacy, tx: tx3Legacy } = await placeOrder(true);
  const legacyOpKey = "bt-legacy-in-window-" + randomUUID();
  const legacyReqDigest = digest([gateway.route, "refund", { key: legacyOpKey, paymentId: tx3Legacy.id }]);
  const legacyNow = new Date();
  await db.insert(paymentSnapshots).values({
    orgId,
    id: legacyReqDigest.slice(0, 32),
    money: { checkoutId: order3Legacy.checkoutId ?? randomUUID(), sessionId: null, parentId: tx3Legacy.id, minor: "600", currency: "CAD", scope: "payment:" + tx3Legacy.id },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: legacyNow,
  });
  await db.insert(providerOperations).values({
    orgId,
    paymentProvider: "braintree",
    providerAccountId: gateway.route.accountId,
    merchantAccountId: gateway.route.merchantAccountId,
    operationKey: legacyOpKey,
    operation: "refund",
    requestDigest: legacyReqDigest,
    state: "unknown",
    createdAt: legacyNow,
    updatedAt: legacyNow,
  });
  const legacyInWindowRes = await fake.transaction.refund(tx3Legacy.id, "6.00");
  assert.equal(legacyInWindowRes.success, true);
  legacyInWindowRes.transaction!.orderId = tx3Legacy.orderId;
  fake.settle(legacyInWindowRes.transaction!.id);
  await pollBraintreeTransactions(db, gateway, orgId, new Date(legacyNow.getTime() + 60_000));
  const [order3LegacyAfter] = await db.select().from(orders).where(eq(orders.id, order3Legacy.id));
  assert.equal(order3LegacyAfter.refundedMinor, 0n, "legacy untagged op must NEVER silently auto-adopt an untagged refund");
  assert.match(order3LegacyAfter.attentionReason ?? "", /requires manual review/i);
  const [legacyOpParked] = await db.select().from(providerOperations).where(eq(providerOperations.operationKey, legacyOpKey));
  assert.equal(legacyOpParked.state, "unknown");
  assert.equal(legacyOpParked.remoteId, null);
  assert.equal(legacyOpParked.lastErrorCode, BRAINTREE_AMBIGUOUS_REFUND_ERROR);
  assert.equal(legacyOpParked.nextDueAt, null);
  const [legacyCandSnap] = await db.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, orgId),
    eq(paymentSnapshots.id, braintreeAmbiguousCandidatesSnapshotId(legacyReqDigest)),
  ));
  assert.ok(legacyCandSnap, "legacy untagged candidate must be persisted for operator review");
  assert.deepEqual(((legacyCandSnap.money as { candidates: { id: string }[] }).candidates).map(c => c.id), [legacyInWindowRes.transaction!.id]);
  const legacyResolved = await resolveAmbiguousBraintreeRefund(gateway, {
    operationKey: legacyOpKey,
    refundTransactionId: legacyInWindowRes.transaction!.id,
    actor: "ops@merchant.test",
    reason: "Operator verified legacy untagged Braintree refund ID",
  });
  assert.equal(legacyResolved.ok, true);
  const [order3LegacyDone] = await db.select().from(orders).where(eq(orders.id, order3Legacy.id));
  assert.equal(order3LegacyDone.refundedMinor, 600n, "explicit operator binding resolves legacy untagged refund cleanly");

  const { order: order3Late, tx: tx3Late } = await placeOrder(true);
  const lateOpKey = "bt-legacy-outside-window-" + randomUUID();
  const lateReqDigest = digest([gateway.route, "refund", { key: lateOpKey, paymentId: tx3Late.id }]);
  const lateOpCreated = new Date(Date.now() - 25 * 60_000);
  await db.insert(paymentSnapshots).values({
    orgId,
    id: lateReqDigest.slice(0, 32),
    money: { checkoutId: order3Late.checkoutId ?? randomUUID(), sessionId: null, parentId: tx3Late.id, minor: "600", currency: "CAD", scope: "payment:" + tx3Late.id },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: lateOpCreated,
  });
  await db.insert(providerOperations).values({
    orgId,
    paymentProvider: "braintree",
    providerAccountId: gateway.route.accountId,
    merchantAccountId: gateway.route.merchantAccountId,
    operationKey: lateOpKey,
    operation: "refund",
    requestDigest: lateReqDigest,
    state: "unknown",
    createdAt: lateOpCreated,
    updatedAt: lateOpCreated,
  });
  const lateExtRes = await fake.transaction.refund(tx3Late.id, "6.00");
  assert.equal(lateExtRes.success, true);
  lateExtRes.transaction!.orderId = tx3Late.orderId;
  fake.settle(lateExtRes.transaction!.id);
  await pollBraintreeTransactions(db, gateway, orgId, new Date());
  const [order3LateAfter] = await db.select().from(orders).where(eq(orders.id, order3Late.id));
  assert.equal(order3LateAfter.refundedMinor, 0n, "legacy untagged op must enforce +15m upper bound and refuse later external refund");
  const [lateOpParked] = await db.select().from(providerOperations).where(eq(providerOperations.operationKey, lateOpKey));
  assert.equal(lateOpParked.lastErrorCode, BRAINTREE_AMBIGUOUS_REFUND_ERROR);
  assert.equal(lateOpParked.nextDueAt, null);

  // 4. Ambiguous multi-candidate refund -> refuses automatic guess, parks for manual review, and resolves cleanly via audited manual resolution!
  const { order: order4, tx: tx4 } = await placeOrder(true);
  const ambKey = randomUUID();
  fake.loseNextResponse = true;
  const crashed4 = await postRefund(order4.id, { amountMinor: 700, reason: "Ambiguous refund" }, ambKey);
  assert.equal(crashed4.status, 502);

  // Locate the stuck operation and strip the tag on candidate A, then inject an untagged equal-amount candidate B on the same parent!
  const [ambRefundRow] = await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order4.id)));
  assert.ok(ambRefundRow);
  const [ambOpBefore] = await db.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, orgId),
    eq(providerOperations.operationKey, ambRefundRow.id),
  ));
  assert.equal(ambOpBefore.state, "unknown");
  const candidateA = [...fake.transactions.values()].find(c => c.refundedTransactionId === tx4.id)!;
  candidateA.orderId = tx4.orderId;
  const extraRes = await fake.transaction.refund(tx4.id, "7.00");
  assert.equal(extraRes.success, true);
  const candidateB = extraRes.transaction!;
  assert.notEqual(candidateA.id, candidateB.id);

  // Automatic findOperation MUST refuse to guess!
  const autoFind = await gateway.findOperation(ambOpBefore.operationKey, { timeoutMs: 2000, retries: 0 });
  assert.equal(autoFind.ok, false);
  assert.deepEqual(!autoFind.ok && autoFind.error, {
    kind: "provider",
    code: "conflict",
    unknown: true,
    reason: "ambiguous_refund",
  });

  // Operation is parked for manual review (nextDueAt = null, lastErrorCode = ambiguous_refund_manual_review).
  const [ambOpParked] = await db.select().from(providerOperations).where(eq(providerOperations.operationKey, ambOpBefore.operationKey));
  assert.equal(ambOpParked.state, "unknown");
  assert.equal(ambOpParked.remoteId, null);
  assert.equal(ambOpParked.lastErrorCode, BRAINTREE_AMBIGUOUS_REFUND_ERROR);
  assert.equal(ambOpParked.nextDueAt, null);

  // Retrying POST /refunds with the same key refuses to create a third refund!
  const retryAmbiguous = await postRefund(order4.id, { amountMinor: 700, reason: "Ambiguous refund" }, ambKey);
  assert.equal(retryAmbiguous.status, 502);
  assert.equal([...fake.transactions.values()].filter(c => c.refundedTransactionId === tx4.id).length, 2,
    "ambiguous refund retry must never submit a third refund");

  // Poller does not silently guess or pick either candidate, and skips parked ambiguous ops!
  await db.update(providerOperations).set({ lastErrorCode: null, nextDueAt: new Date(Date.now() - 1000) })
    .where(eq(providerOperations.operationKey, ambOpBefore.operationKey));
  await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 60_000));
  const [ambOrderFlagged] = await db.select().from(orders).where(eq(orders.id, order4.id));
  assert.match(ambOrderFlagged.attentionReason ?? "", /requires manual review/i);
  assert.equal(ambOrderFlagged.refundedMinor, 0n);

  // Audited manual resolution rejects invalid / unrelated / already-claimed IDs.
  const badId = await resolveAmbiguousBraintreeRefund(gateway, {
    operationKey: ambOpBefore.operationKey,
    refundTransactionId: "bt_not_on_parent",
    actor: "ops@merchant.test",
    reason: "Wrong ID",
  });
  assert.equal(badId.ok, false);
  const claimedSiblingAttempt = await resolveAmbiguousBraintreeRefund(gateway, {
    operationKey: ambOpBefore.operationKey,
    refundTransactionId: sibling1Id,
    actor: "ops@merchant.test",
  });
  assert.equal(claimedSiblingAttempt.ok, false);
  const wrongAmountRes = await fake.transaction.refund(tx4.id, "1.00");
  assert.equal(wrongAmountRes.success, true);
  const wrongAmountAttempt = await resolveAmbiguousBraintreeRefund(gateway, {
    operationKey: ambOpBefore.operationKey,
    refundTransactionId: wrongAmountRes.transaction!.id,
    actor: "ops@merchant.test",
  });
  assert.equal(wrongAmountAttempt.ok, false);

  // Settle candidateB and resolve cleanly via audited manual resolution!
  fake.settle(candidateB.id);
  const resolved = await resolveAmbiguousBraintreeRefund(gateway, {
    operationKey: ambOpBefore.operationKey,
    refundTransactionId: candidateB.id,
    actor: "ops@merchant.test",
    reason: "Verified exact refund ID in Braintree Control Panel",
  });
  assert.equal(resolved.ok, true, JSON.stringify(resolved.ok ? null : resolved.error));
  assert.equal(resolved.ok && resolved.value.id, candidateB.id);
  assert.equal(resolved.ok && resolved.value.status, "succeeded");

  // Verify audited immutable snapshot record, operation state, refund row, and order refundedMinor!
  const [auditSnap] = await db.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, orgId),
    eq(paymentSnapshots.id, braintreeManualResolutionSnapshotId(ambOpBefore.requestDigest)),
  ));
  assert.ok(auditSnap, "manual resolution must persist an immutable audit record in cm__payment_snapshots");
  assert.equal((auditSnap.money as { actor: string; refundTransactionId: string }).actor, "ops@merchant.test");
  assert.equal((auditSnap.money as { refundTransactionId: string }).refundTransactionId, candidateB.id);

  const [ambOpDone] = await db.select().from(providerOperations).where(eq(providerOperations.operationKey, ambOpBefore.operationKey));
  assert.equal(ambOpDone.state, "confirmed");
  assert.equal(ambOpDone.remoteId, candidateB.id);
  assert.equal(ambOpDone.nextDueAt, null);

  const [ambRefundDone] = await db.select().from(refunds).where(eq(refunds.id, ambRefundRow.id));
  assert.equal(ambRefundDone.status, "succeeded");
  assert.equal(ambRefundDone.providerRefundId, candidateB.id);

  const [order4Done] = await db.select().from(orders).where(eq(orders.id, order4.id));
  assert.equal(order4Done.refundedMinor, 700n);
  assert.equal(order4Done.financialStatus, "partially_refunded");

  // Manual resolution is idempotent for the same ID and rejects conflicting reassignment to candidateA.
  const idempotentResolve = await resolveAmbiguousBraintreeRefund(gateway, {
    operationKey: ambOpBefore.operationKey,
    refundTransactionId: candidateB.id,
    actor: "ops@merchant.test",
  });
  assert.equal(idempotentResolve.ok, true);
  const conflictingResolve = await resolveAmbiguousBraintreeRefund(gateway, {
    operationKey: ambOpBefore.operationKey,
    refundTransactionId: candidateA.id,
    actor: "ops@merchant.test",
  });
  assert.equal(conflictingResolve.ok, false);
});

test("P1-2 PG18: late settled Braintree credit after failed refund persists manual reconciliation finding instead of silently dropping it", async (t) => {
  const { db, orgId, route, fake, gateway, placeOrder, postRefund, deliverCreditSettlement } = await braintreeOrderFixture(t, "refund_bt_late_credit");

  // 1. Refund with existing provider_operations row: settlement_declined -> later transaction_settled arrives.
  const { order, tx } = await placeOrder(true);
  const res = await postRefund(order.id, { amountMinor: 700, reason: "Late credit case" });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const creditId = res.json.refund.id;

  fake.transactions.get(creditId)!.status = "settlement_declined";
  await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 60_000));
  const [failedRefund] = await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.providerRefundId, creditId)));
  assert.equal(failedRefund.status, "failed");

  // Late settled credit arrives via webhook after refund was marked failed.
  fake.transactions.get(creditId)!.status = "submitted_for_settlement";
  await deliverCreditSettlement(creditId);

  const [orderAfterLate] = await db.select().from(orders).where(eq(orders.id, order.id));
  assert.equal(orderAfterLate.refundedMinor, 0n, "late credit must not blindly mutate refundedMinor without operator verification");
  assert.match(orderAfterLate.attentionReason ?? "", /late_credit_after_failed_refund/);

  const [findingSnap] = await db.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, orgId),
    eq(paymentSnapshots.id, lateCreditFindingSnapshotId(route, creditId)),
  ));
  assert.ok(findingSnap, "late settled credit must persist an immutable reconciliation finding snapshot");
  assert.equal((findingSnap.money as Record<string, unknown>).kind, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR);
  assert.equal((findingSnap.money as Record<string, unknown>).providerRefundId, creditId);

  const [reopenedOp] = await db.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, orgId),
    eq(providerOperations.operationKey, failedRefund.id),
  ));
  assert.equal(reopenedOp.state, "unknown");
  assert.equal(reopenedOp.remoteId, creditId);
  assert.equal(reopenedOp.lastErrorCode, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR);
  assert.equal(reopenedOp.nextDueAt, null);

  // Duplicate delivery stays idempotent, and poller leaves the parked finding untouched.
  await withTx(db, txDb => settleDirectRefund(txDb, {
    kind: "refund",
    route,
    version: 1,
    eventId: `dup:${randomUUID()}`,
    occurredAt: new Date().toISOString(),
    providerPaymentId: tx.id,
    providerRefundId: creditId,
    refund: { id: creditId, paymentId: tx.id, amount: { minor: 700n, currency: "CAD" }, status: "succeeded" },
  }, new Date()), { orgId });
  await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 120_000));
  const [opAfterPoll] = await db.select().from(providerOperations).where(eq(providerOperations.operationKey, failedRefund.id));
  assert.equal(opAfterPoll.lastErrorCode, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR);

  // 2. External failed refund with NO prior provider_operations row: late settled credit creates a queue entry.
  const { order: extOrder, tx: extTx } = await placeOrder(true);
  const extCreditId = `bt_ext_late_${randomUUID().slice(0, 8)}`;
  const extRefundId = randomUUID();
  await db.insert(refunds).values({
    orgId,
    id: extRefundId,
    orderId: extOrder.id,
    paymentProvider: "braintree",
    providerAccountId: route.accountId,
    merchantAccountId: route.merchantAccountId,
    providerPaymentId: extTx.id,
    providerRefundId: extCreditId,
    status: "failed",
    amountMinor: 500n,
    createdAt: new Date(),
  });
  await withTx(db, txDb => settleDirectRefund(txDb, {
    kind: "refund",
    route,
    version: 1,
    eventId: `ext_late:${randomUUID()}`,
    occurredAt: new Date().toISOString(),
    providerPaymentId: extTx.id,
    providerRefundId: extCreditId,
    refund: { id: extCreditId, paymentId: extTx.id, amount: { minor: 500n, currency: "CAD" }, status: "succeeded" },
  }, new Date()), { orgId });

  const listed = await withOrg(orgId, () => listPaymentReconciliationItems(db, orgId, { provider: "braintree" }));
  const extItem = listed.items.find(i => i.providerOperationId === extCreditId);
  assert.ok(extItem, "late credit without prior provider_operations row must surface in reconciliation queue");
  assert.equal(extItem.state, "needs_manual_resolution");
  assert.equal(extItem.reason, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR);
  assert.equal(extItem.orderId, extOrder.id);
  assert.equal(extItem.amountMinor, "500");

  // 3. Polled late credit (cm__refunds already marked failed while provider_operations is still due for polling)
  //    MUST preserve lastErrorCode = late_credit_after_failed_refund and NOT clobber it back to null!
  const { order: pollLateOrder } = await placeOrder(true);
  const pollLateRes = await postRefund(pollLateOrder.id, { amountMinor: 600, reason: "Polled late credit" });
  assert.equal(pollLateRes.status, 201, JSON.stringify(pollLateRes.json));
  const pollCreditId = pollLateRes.json.refund.id;
  await db.update(refunds).set({ status: "failed" })
    .where(and(eq(refunds.orgId, orgId), eq(refunds.providerRefundId, pollCreditId)));
  const [pollLateOpBefore] = await db.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.remoteId, pollCreditId)));
  assert.ok(pollLateOpBefore);
  fake.settle(pollCreditId);
  await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 60_000));
  const [pollLateOpAfter] = await db.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, pollLateOpBefore.operationKey)));
  assert.equal(pollLateOpAfter.state, "unknown");
  assert.equal(pollLateOpAfter.lastErrorCode, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR, "Braintree poller must preserve late_credit_after_failed_refund");
  assert.equal(pollLateOpAfter.nextDueAt, null);
  assert.equal((await db.select().from(orders).where(eq(orders.id, pollLateOrder.id)))[0].refundedMinor, 0n);
});

test("P0-3 & P1-1 PG18: Braintree poller never marks reversal failed on lookup errors/empty lookup, recognizes beta.10 legacy 8-hex reversal keys, and quarantines ambiguous histories", async (t) => {
  const { db, orgId, route, fake, gateway, shop } = await braintreeOrderFixture(t, "refund_bt_p03_p11");
  const call = { timeoutMs: 2_000, retries: 0 } as const;

  async function seedBraintreeReversalParent(amountMinor = 2500n) {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    const checkoutId = randomUUID();
    const createdAt = new Date();
    await db.insert(checkouts).values({
      orgId,
      id: checkoutId,
      cartId: cart.id,
      cartVersion: 1,
      status: "open",
      currency: "CAD",
      subtotalMinor: amountMinor,
      totalMinor: amountMinor,
      lines: [],
      paymentProvider: "braintree",
      providerAccountId: route.accountId,
      merchantAccountId: route.merchantAccountId,
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt,
    });
    const sess = await gateway.createSession({
      key: `bt-poller-sess-${checkoutId}`,
      checkoutId,
      snapshotId: checkoutId,
      method: "embedded",
      capture: "auto",
      amount: { currency: "CAD", minor: amountMinor },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    const confirmKey = `bt-poller-conf-${checkoutId}`;
    const paid = await gateway.confirm({ key: confirmKey, sessionId: sess.value.id, token: fake.nonce("card") }, call);
    assert.ok(paid.ok && paid.value.paymentId);
    fake.settle(paid.value.paymentId);
    await db.update(providerOperations).set({
      state: "unknown",
      lastErrorCode: RECONCILED_REFUND_PENDING_ERROR,
      nextDueAt: new Date(Date.now() - 1_000),
    }).where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, confirmKey)));
    return { checkoutId, confirmKey, paymentId: paid.value.paymentId };
  }

  // 1. P0-3: Braintree poller receiving provider config/conflict (unknown:false) or empty lookup MUST NOT mark parent reconciled_refund_failed!
  const p03Case = await seedBraintreeReversalParent();
  const childKey = `recon_refund_${p03Case.confirmKey}`;
  const childDigest = digest([route, "refund", childKey]);
  await db.insert(paymentSnapshots).values({
    orgId,
    id: childDigest.slice(0, 32),
    money: { checkoutId: p03Case.checkoutId, sessionId: null, parentId: p03Case.paymentId, minor: "2500", currency: "CAD" },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: new Date(),
  });
  await db.insert(providerOperations).values({
    orgId,
    paymentProvider: "braintree",
    providerAccountId: route.accountId,
    merchantAccountId: route.merchantAccountId,
    operationKey: childKey,
    operation: "refund",
    requestDigest: childDigest,
    state: "unknown",
    remoteId: null,
    nextDueAt: new Date(Date.now() + 600_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const errorVariants = [
    { ok: false as const, error: { kind: "provider" as const, code: "configuration" as const, unknown: false } },
    { ok: false as const, error: { kind: "provider" as const, code: "conflict" as const, unknown: false } },
    { ok: true as const, value: null },
  ];
  for (const variant of errorVariants) {
    await db.update(providerOperations).set({ nextDueAt: new Date(Date.now() - 1_000) })
      .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, p03Case.confirmKey)));
    const wrappedGateway = {
      ...gateway,
      findOperation: async () => variant,
    };
    await pollBraintreeTransactions(db, wrappedGateway, orgId, new Date());
    const [parentAfter] = await db.select().from(providerOperations)
      .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, p03Case.confirmKey)));
    assert.equal(parentAfter.state, "unknown");
    assert.equal(parentAfter.lastErrorCode, RECONCILED_REFUND_PENDING_ERROR, "Braintree lookup error/empty lookup must NEVER flip reversal to reconciled_refund_failed");
    assert.ok(parentAfter.nextDueAt !== null);
  }

  // 2. P1-1: Failed base + pending beta.10 legacy 8-hex Braintree retry -> poller tracks legacy key, settles cleanly when credit settles!
  const legacyOk = await seedBraintreeReversalParent();
  const baseCreated = new Date(Date.now() - 20_000);
  const baseDigest = digest([route, "refund", `recon_refund_${legacyOk.confirmKey}`]);
  await db.insert(paymentSnapshots).values({
    orgId,
    id: baseDigest.slice(0, 32),
    money: { checkoutId: legacyOk.checkoutId, sessionId: null, parentId: legacyOk.paymentId, minor: "2500", currency: "CAD" },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: baseCreated,
  });
  await db.insert(providerOperations).values({
    orgId,
    paymentProvider: "braintree",
    providerAccountId: route.accountId,
    merchantAccountId: route.merchantAccountId,
    operationKey: `recon_refund_${legacyOk.confirmKey}`,
    operation: "refund",
    requestDigest: baseDigest,
    state: "refused",
    lastErrorCode: "declined",
    nextDueAt: null,
    createdAt: baseCreated,
    updatedAt: baseCreated,
  });
  const legacyKey = `recon_refund_${legacyOk.confirmKey}_019c1234`;
  const legacyRefund = await gateway.refund({
    key: legacyKey,
    paymentId: legacyOk.paymentId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.ok(legacyRefund.ok && legacyRefund.value.status === "pending");
  const txCountBeforePoll = fake.transactions.size;

  // Poll while legacy credit is pending -> stays reconciled_refund_pending, 0 new transactions.
  await pollBraintreeTransactions(db, gateway, orgId, new Date());
  const [legacyStillPending] = await db.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, legacyOk.confirmKey)));
  assert.equal(legacyStillPending.state, "unknown");
  assert.equal(legacyStillPending.lastErrorCode, RECONCILED_REFUND_PENDING_ERROR);
  assert.equal(fake.transactions.size, txCountBeforePoll);

  // Settle legacy credit -> next poll completes reversal and expires checkout!
  fake.settle(legacyRefund.value.id);
  await pollBraintreeTransactions(db, gateway, orgId, new Date(Date.now() + 10 * 60_000));
  const [legacyDone] = await db.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, legacyOk.confirmKey)));
  assert.equal(legacyDone.state, "refused");
  assert.equal(legacyDone.lastErrorCode, "reconciled_refunded");
  assert.equal(legacyDone.nextDueAt, null);
  assert.equal((await db.select().from(checkouts).where(eq(checkouts.id, legacyOk.checkoutId)))[0].status, "expired");
  assert.equal(fake.transactions.size, txCountBeforePoll);

  // 3. P1-1: Failed base + two non-refused beta.10 legacy 8-hex retries -> quarantined into ambiguous_refund_manual_review!
  const legacyAmb = await seedBraintreeReversalParent();
  const ambKeys = [
    { key: `recon_refund_${legacyAmb.confirmKey}`, state: "refused", at: new Date(Date.now() - 30_000) },
    { key: `recon_refund_${legacyAmb.confirmKey}_019c7777`, state: "unknown", at: new Date(Date.now() - 20_000) },
    { key: `recon_refund_${legacyAmb.confirmKey}_019c8888`, state: "unknown", at: new Date(Date.now() - 10_000) },
  ];
  for (const row of ambKeys) {
    const d = digest([route, "refund", row.key]);
    await db.insert(paymentSnapshots).values({
      orgId,
      id: d.slice(0, 32),
      money: { checkoutId: legacyAmb.checkoutId, sessionId: null, parentId: legacyAmb.paymentId, minor: "2500", currency: "CAD" },
      currency: "CAD",
      lines: [],
      tax: {},
      createdAt: row.at,
    });
    await db.insert(providerOperations).values({
      orgId,
      paymentProvider: "braintree",
      providerAccountId: route.accountId,
      merchantAccountId: route.merchantAccountId,
      operationKey: row.key,
      operation: "refund",
      requestDigest: d,
      state: row.state,
      nextDueAt: row.state === "refused" ? null : new Date(Date.now() + 600_000),
      createdAt: row.at,
      updatedAt: row.at,
    });
  }
  await pollBraintreeTransactions(db, gateway, orgId, new Date());
  const [ambParentAfter] = await db.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, legacyAmb.confirmKey)));
  assert.equal(ambParentAfter.state, "unknown");
  assert.equal(ambParentAfter.lastErrorCode, BRAINTREE_AMBIGUOUS_REFUND_ERROR);
  assert.equal(ambParentAfter.nextDueAt, null);
});
