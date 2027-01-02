import assert from "node:assert/strict";
import { randomBytes, randomUUID, randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { checkoutDepsFor } from "../checkout/config.ts";
import { newCart, seedShop, testApp } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import {
  agentPaymentAttempts,
  checkouts,
  inventoryLevels,
  inventoryReservations,
  orders,
  outbox,
  paymentAccounts,
  paymentSnapshots,
  paymentTransactions,
  products,
  providerOperations,
  refunds,
  shops,
  variants,
} from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { drainProviderEvents, pollPayPalOperations } from "../ops/provider-replay-worker.ts";
import { createApp } from "../server.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { registerPayPalWebhooks } from "../webhooks/paypal.ts";
import { registerMerchantAccount } from "./accounts.ts";
import { FakePayPal, fakePayPalSignature } from "./fake-paypal.ts";
import {
  analyzeReversalHistory,
  CHECKOUT_RELEASE_FAILED_ERROR,
  createPayPalGateway,
  parseReversalAttemptKey,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_CAPTURE_PENDING_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING,
  PAYPAL_REFUND_FAILED_ERROR,
  paypalAmbiguousCandidatesSnapshotId,
  paypalExternalRefundSnapshotId,
  paypalOperationDigest,
  paypalPostCaptureObservationSnapshotId,
  paypalRefundAttemptCustomId,
  paypalRefundAttemptWireKey,
  paypalRequestSnapshotId,
  paypalResponseSnapshotId,
  paypalSettlementSnapshotId,
  RECONCILED_REFUND_PENDING_ERROR,
  resolveAmbiguousPayPalRefund,
} from "./paypal-adapter.ts";
import { LATE_CREDIT_AFTER_FAILED_REFUND_ERROR } from "./braintree-settlement.ts";
import { PayPalClient } from "./paypal-client.ts";
import { extractPayPalParentCaptureId, normalizePayPalEvent, verifyPayPalRefundParentCapture } from "./paypal-webhooks.ts";
import { encodeOperationId } from "./reconciliation-api.ts";
import type { Purchase } from "./port.ts";

const call = { timeoutMs: 2_000, retries: 0 } as const;

async function paypalRefundFixture(t: TestContext, tag: string) {
  const { admin: { pool, db: adminDb }, app: { db: appDb } } = await restrictedTestDatabase(t, tag);
  const previousSecret = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (previousSecret === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previousSecret;
  });

  const shop = await seedShop(adminDb, { stockA: 10, stockB: 10 });
  const { orgId } = shop;
  const merchantRef = "PP_ASYNC_SELLER";
  const [account] = await adminDb.insert(paymentAccounts).values({
    orgId,
    id: randomUUIDv7(),
    paymentProvider: "paypal",
    merchantRef,
    authMode: "oauth_partner",
    live: false,
    accepting: true,
    chargesEnabled: true,
  }).returning();
  const child = await withOrg(orgId, () => registerMerchantAccount(adminDb, orgId, {
    providerAccountId: account.id,
    externalRef: merchantRef,
    currency: "CAD",
    isDefault: true,
  }));
  await adminDb.update(shops)
    .set({ defaultPaymentProvider: "paypal", defaultPaymentAccountId: account.id })
    .where(eq(shops.orgId, orgId));

  const route = {
    orgId,
    paymentProvider: "paypal" as const,
    accountId: account.id,
    merchantAccountId: child.id,
    live: false,
  };
  let clock = Date.now();
  const now = () => clock;
  const fake = new FakePayPal(now);
  const env = {
    PAYPAL_PARTNER_BN_CODE: "BN",
    PAYPAL_PARTNER_TEST_CLIENT_ID: "platform",
    PAYPAL_PARTNER_TEST_CLIENT_SECRET: "test-only",
    PAYPAL_PARTNER_MERCHANT_ID_TEST: "partner",
    PAYPAL_PARTNER_WEBHOOK_ID_TEST: "partner_hook",
  };
  const freshGateway = () => createPayPalGateway(
    route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", merchantId: merchantRef, fetch: fake.fetch, now }),
    { db: appDb, now },
  );

  let activeGateway = freshGateway();
  const settings = settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "paypal" });
  const payments = paymentsFromSettings(settings, env, [], orgId);
  const deps = {
    ...checkoutDepsFor(env, settings, payments),
    paymentsShop: orgId,
    paypalPrimary: true,
    paypal: { accountId: account.id, clientId: "platform", merchantId: merchantRef, live: false },
    registry: () => new Map([[child.id, activeGateway]]),
    scheduledRegistry: async () => new Map([[child.id, activeGateway]]),
  };
  const app = await createApp(adminDb, deps);
  const webhooks = new Hono();
  registerPayPalWebhooks(webhooks, appDb, env, fake.fetch);
  const ownerKey = testKey("pp-async-owner");
  await seedKey(adminDb, orgId, ownerKey);

  async function placeOrder(totalMinor = 2500n) {
    const sess = await activeGateway.createSession({
      key: `pp-sess-${randomUUID()}`,
      checkoutId: randomUUID(),
      snapshotId: "snap",
      method: "paypal",
      capture: "auto",
      amount: { currency: "CAD", minor: totalMinor },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    fake.approve(sess.value.id);
    const paid = await activeGateway.confirm({
      key: `pp-conf-${randomUUID()}`,
      sessionId: sess.value.id,
      token: sess.value.id,
    }, call);
    assert.ok(paid.ok && paid.value.paymentId && paid.value.chargeId);
    const orderId = randomUUID();
    const orderNum = Math.floor(Math.random() * 900_000) + 1000;
    const createdAt = new Date(now());
    await adminDb.insert(orders).values({
      orgId,
      id: orderId,
      legacyId: BigInt(orderNum),
      number: orderNum,
      displayName: `#${orderNum}`,
      status: "open",
      financialStatus: "paid",
      fulfillmentStatus: "unfulfilled",
      currency: "CAD",
      subtotalMinor: totalMinor,
      discountMinor: 0n,
      shippingMinor: 0n,
      taxMinor: 0n,
      totalMinor,
      capturedMinor: totalMinor,
      refundedMinor: 0n,
      paymentProvider: "paypal",
      providerAccountId: account.id,
      merchantAccountId: child.id,
      providerSessionId: sess.value.id,
      providerPaymentId: paid.value.paymentId,
      providerChargeId: paid.value.chargeId,
      providerAmountTotalMinor: totalMinor,
      email: "buyer@example.org",
      placedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    });
    await adminDb.insert(paymentTransactions).values({
      orgId,
      id: randomUUID(),
      orderId,
      provider: "paypal",
      providerAccountId: account.id,
      merchantAccountId: child.id,
      providerPaymentId: paid.value.paymentId,
      providerChargeId: paid.value.chargeId,
      providerObjectId: paid.value.paymentId,
      kind: "sale",
      status: "succeeded",
      amountMinor: totalMinor,
      currency: "CAD",
      providerCurrency: "CAD",
      providerEventId: `sale:${orderId}`,
      createdAt,
    });
    return { orderId, captureId: paid.value.chargeId, paymentId: paid.value.paymentId };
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
      json: await res.json() as { refund: { status: string; id: string }; error?: string },
    };
  }

  async function deliverWebhook(eventType: string, resource: object, eventId = randomUUID(), opts?: { omitDefaultPayer?: boolean }) {
    const payloadResource = opts?.omitDefaultPayer ? resource : { payer: { merchant_id: merchantRef }, ...resource };
    const body = { id: eventId, event_type: eventType, resource: payloadResource };
    const raw = JSON.stringify(body);
    const transmissionId = randomUUID();
    const time = new Date().toISOString();
    const sig = fakePayPalSignature(transmissionId, time, "partner_hook", raw);
    const res = await webhooks.request("/webhooks/paypal/partner/test", {
      method: "POST",
      body: raw,
      headers: {
        "paypal-transmission-id": transmissionId,
        "paypal-transmission-time": time,
        "paypal-transmission-sig": sig,
        "paypal-auth-algo": "SHA256withRSA",
        "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT",
      },
    });
    assert.equal(res.status, 200, `${eventType} failed with status ${res.status}`);
    return { eventId, body: await res.json() as { receipt: string } };
  }

  return {
    pool,
    adminDb,
    appDb,
    shop,
    orgId,
    route,
    merchantRef,
    childId: child.id,
    ownerKey,
    fake,
    deps,
    app,
    freshGateway,
    setActiveGateway(gw: ReturnType<typeof freshGateway>) {
      activeGateway = gw;
      return gw;
    },
    restartGateway() {
      activeGateway = freshGateway();
      return activeGateway;
    },
    getGateway: () => activeGateway,
    advanceClock(ms: number) { clock += ms; },
    now,
    placeOrder,
    postRefund,
    deliverWebhook,
  };
}

test("PG18: cm__payment_snapshots_immutable trigger is active and PayPal pending->succeeded / pending->failed settle cleanly via worker, webhook, and restart", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p04_async");

  const triggerCheck = await f.pool.query<{ tgname: string; tgenabled: string }>(
    `select tgname, tgenabled::text from pg_trigger where tgrelid = 'base.cm__payment_snapshots'::regclass and tgname = 'cm__payment_snapshots_immutable'`,
  );
  assert.equal(triggerCheck.rows.length, 1);
  assert.equal(triggerCheck.rows[0].tgenabled, "O");

  const snapProbeId = randomUUID();
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.orgId,
    id: snapProbeId,
    money: { probe: 1 },
    lines: [],
    tax: {},
    currency: "CAD",
    createdAt: new Date(),
  });
  await assert.rejects(
    f.pool.query(`update base.cm__payment_snapshots set money = '{"probe":2}'::jsonb where org_id = $1 and id = $2`, [f.orgId, snapProbeId]),
    /immutable|refuse|cannot change|money/i,
  );

  const order1 = await f.placeOrder(2500n);
  f.fake.nextRefundStatus = "PENDING";
  const req1Key = randomUUID();
  const res1 = await f.postRefund(order1.orderId, { amountMinor: 1000, reason: "Pending refund worker settle" }, req1Key);
  assert.equal(res1.status, 201, JSON.stringify(res1.json));
  assert.equal(res1.json.refund.status, "pending");
  const refund1Id = res1.json.refund.id;

  const [op1Pending] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.orgId),
    eq(providerOperations.operation, "refund"),
    eq(providerOperations.remoteId, refund1Id),
  ));
  assert.equal(op1Pending.state, "confirmed");
  assert.ok(op1Pending.nextDueAt);
  const [row1Pending] = await f.adminDb.select().from(refunds).where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, refund1Id)));
  assert.equal(row1Pending.status, "pending");

  const refundsBeforeRetry = f.fake.refunds.size;
  const retry1 = await f.postRefund(order1.orderId, { amountMinor: 1000, reason: "Pending refund worker settle" }, req1Key);
  assert.equal(retry1.status, 201);
  assert.equal(retry1.json.refund.id, refund1Id);
  assert.equal(f.fake.refunds.size, refundsBeforeRetry);

  const freshGwAfterRestart = f.restartGateway();

  await pollPayPalOperations(f.appDb, freshGwAfterRestart, new Date(Date.now() + 1_000));
  const [op1StillPending] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, op1Pending.operationKey));
  assert.ok(op1StillPending.nextDueAt);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, order1.orderId)))[0].refundedMinor, 0n);

  f.fake.setRefundStatus(refund1Id, "COMPLETED");
  await f.adminDb.update(providerOperations).set({ nextDueAt: new Date(Date.now() - 1_000) })
    .where(eq(providerOperations.operationKey, op1Pending.operationKey));
  await drainProviderEvents(f.appDb, {
    scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]),
  }, f.orgId);

  const [row1Done] = await f.adminDb.select().from(refunds).where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, refund1Id)));
  assert.equal(row1Done.status, "succeeded");
  const [order1Done] = await f.adminDb.select().from(orders).where(eq(orders.id, order1.orderId));
  assert.equal(order1Done.refundedMinor, 1000n);
  assert.equal(order1Done.financialStatus, "partially_refunded");
  const [op1Done] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, op1Pending.operationKey));
  assert.equal(op1Done.nextDueAt, null);

  const snaps1 = await f.adminDb.select({ id: paymentSnapshots.id, money: paymentSnapshots.money }).from(paymentSnapshots)
    .where(and(
      eq(paymentSnapshots.orgId, f.orgId),
      inArray(paymentSnapshots.id, [
        paypalResponseSnapshotId(op1Pending.requestDigest),
        paypalSettlementSnapshotId(op1Pending.requestDigest, "succeeded"),
      ]),
    ));
  assert.equal(snaps1.length, 2);
  const byId1 = new Map(snaps1.map(s => [s.id.replaceAll("-", ""), (s.money as { value: { status: string } }).value.status]));
  assert.equal(byId1.get(paypalResponseSnapshotId(op1Pending.requestDigest)), "pending");
  assert.equal(byId1.get(paypalSettlementSnapshotId(op1Pending.requestDigest, "succeeded")), "succeeded");

  const order2 = await f.placeOrder(2500n);
  f.fake.nextRefundStatus = "PENDING";
  const res2 = await f.postRefund(order2.orderId, { amountMinor: 2000, reason: "Pending then failed poll" });
  assert.equal(res2.status, 201);
  assert.equal(res2.json.refund.status, "pending");
  const refund2Id = res2.json.refund.id;

  const blockedWhilePending = await f.postRefund(order2.orderId, { amountMinor: 1000, reason: "Blocked by pending" });
  assert.equal(blockedWhilePending.status, 409);

  f.fake.setRefundStatus(refund2Id, "FAILED");
  await drainProviderEvents(f.appDb, {
    scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]),
  }, f.orgId);

  const [row2Failed] = await f.adminDb.select().from(refunds).where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, refund2Id)));
  assert.equal(row2Failed.status, "failed");
  const [order2AfterFail] = await f.adminDb.select().from(orders).where(eq(orders.id, order2.orderId));
  assert.equal(order2AfterFail.refundedMinor, 0n);
  assert.equal(order2AfterFail.financialStatus, "paid");
  assert.match(order2AfterFail.attentionReason ?? "", /settlement declined/);

  const replacementFull = await f.postRefund(order2.orderId, { amountMinor: 2500, reason: "Full refund after failure" });
  assert.equal(replacementFull.status, 201, JSON.stringify(replacementFull.json));
  assert.equal(replacementFull.json.refund.status, "succeeded");
  const [order2Refunded] = await f.adminDb.select().from(orders).where(eq(orders.id, order2.orderId));
  assert.equal(order2Refunded.refundedMinor, 2500n);
  assert.equal(order2Refunded.financialStatus, "refunded");

  const order3 = await f.placeOrder(2500n);
  f.fake.nextRefundStatus = "PENDING";
  const res3 = await f.postRefund(order3.orderId, { amountMinor: 1200, reason: "Webhook settle" });
  assert.equal(res3.status, 201);
  const refund3Id = res3.json.refund.id;
  const refund3Resource = f.fake.refunds.get(refund3Id)!;
  f.fake.setRefundStatus(refund3Id, "COMPLETED");

  const delivered = await f.deliverWebhook("PAYMENT.CAPTURE.REFUNDED", refund3Resource);
  assert.equal(delivered.body.receipt, "received");
  const dupSameId = await f.deliverWebhook("PAYMENT.CAPTURE.REFUNDED", refund3Resource, delivered.eventId);
  assert.equal(dupSameId.body.receipt, "duplicate");
  const dupNewId = await f.deliverWebhook("PAYMENT.CAPTURE.REFUNDED", refund3Resource);
  assert.equal(dupNewId.body.receipt, "received");

  const latePending = await f.deliverWebhook("PAYMENT.REFUND.PENDING", { ...refund3Resource, status: "PENDING" });
  assert.equal(latePending.body.receipt, "received");

  const [row3] = await f.adminDb.select().from(refunds).where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, refund3Id)));
  assert.equal(row3.status, "succeeded");
  const [order3After] = await f.adminDb.select().from(orders).where(eq(orders.id, order3.orderId));
  assert.equal(order3After.refundedMinor, 1200n);
  const [op3] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.orgId),
    eq(providerOperations.remoteId, refund3Id),
  ));
  assert.equal(op3.nextDueAt, null);
  const found3 = await f.freshGateway().findOperation(op3.operationKey, call);
  assert.ok(found3.ok && found3.value && "status" in found3.value && found3.value.status === "succeeded");

  const order4 = await f.placeOrder(2500n);
  f.fake.nextRefundStatus = "PENDING";
  const res4 = await f.postRefund(order4.orderId, { amountMinor: 2500, reason: "Webhook fail" });
  assert.equal(res4.status, 201);
  const refund4Id = res4.json.refund.id;
  const refund4Resource = f.fake.refunds.get(refund4Id)!;
  f.fake.setRefundStatus(refund4Id, "FAILED");

  assert.equal((await f.deliverWebhook("PAYMENT.REFUND.FAILED", refund4Resource)).body.receipt, "received");
  assert.equal((await f.deliverWebhook("PAYMENT.REFUND.PENDING", { ...refund4Resource, status: "PENDING" })).body.receipt, "received");
  assert.equal((await f.deliverWebhook("PAYMENT.CAPTURE.REFUNDED", { ...refund4Resource, status: "COMPLETED" })).body.receipt, "received");

  const [row4] = await f.adminDb.select().from(refunds).where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, refund4Id)));
  assert.equal(row4.status, "failed");
  const [order4After] = await f.adminDb.select().from(orders).where(eq(orders.id, order4.orderId));
  assert.equal(order4After.refundedMinor, 0n);

  const retryAfterWebhookFail = await f.postRefund(order4.orderId, { amountMinor: 2500, reason: "Retry after webhook fail" });
  assert.equal(retryAfterWebhookFail.status, 201, JSON.stringify(retryAfterWebhookFail.json));
  assert.equal(retryAfterWebhookFail.json.refund.status, "succeeded");

  const capture4 = f.fake.captures.get(order4.captureId)!;
  assert.equal((await f.deliverWebhook("PAYMENT.CAPTURE.PENDING", { ...capture4, payee: { merchant_id: f.merchantRef } })).body.receipt, "received");
  const [order4StillRefunded] = await f.adminDb.select().from(orders).where(eq(orders.id, order4.orderId));
  assert.equal(order4StillRefunded.financialStatus, "refunded");
});

test("PG18: PayPal recoverRefund correlates concurrent same-amount refunds by custom_id and refuses untagged ambiguous guessing", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p14_concurrent_refunds");

  const order1 = await f.placeOrder(3000n);
  const keyA = "pp-conc-a-" + randomUUID();
  const keyB = "pp-conc-b-" + randomUUID();

  f.fake.fault("timeout", /\/refund$/);
  const resA = await f.freshGateway().refund({ key: keyA, paymentId: order1.captureId, amount: { currency: "CAD", minor: 1000n } }, call);
  assert.equal(resA.ok, false);

  f.fake.fault("timeout", /\/refund$/);
  const resB = await f.freshGateway().refund({ key: keyB, paymentId: order1.captureId, amount: { currency: "CAD", minor: 1000n } }, call);
  assert.equal(resB.ok, false);

  const createdRefunds = [...f.fake.refunds.values()].filter(r => r.supplementary_data.related_ids.capture_id === order1.captureId);
  assert.equal(createdRefunds.length, 2);
  const [refundA, refundB] = createdRefunds;
  assert.ok(refundA.custom_id?.startsWith("rf_"));
  assert.ok(refundB.custom_id?.startsWith("rf_"));
  assert.notEqual(refundA.custom_id, refundB.custom_id);

  const recoveredB = await f.freshGateway().findOperation(keyB, call);
  assert.ok(recoveredB.ok && recoveredB.value && "status" in recoveredB.value);
  assert.equal(recoveredB.value.id, refundB.id);

  const recoveredA = await f.freshGateway().findOperation(keyA, call);
  assert.ok(recoveredA.ok && recoveredA.value && "status" in recoveredA.value);
  assert.equal(recoveredA.value.id, refundA.id);

  const keyC = "pp-conc-c-" + randomUUID();
  const keyD = "pp-conc-d-" + randomUUID();
  f.fake.fault("503", /\/refund$/);
  assert.equal((await f.freshGateway().refund({ key: keyC, paymentId: order1.captureId, amount: { currency: "CAD", minor: 1000n } }, call)).ok, false);
  f.fake.fault("timeout", /\/refund$/);
  assert.equal((await f.freshGateway().refund({ key: keyD, paymentId: order1.captureId, amount: { currency: "CAD", minor: 1000n } }, call)).ok, false);

  const recoveredC = await f.freshGateway().findOperation(keyC, call);
  assert.deepEqual(recoveredC, { ok: true, value: null });
  const recoveredD = await f.freshGateway().findOperation(keyD, call);
  assert.ok(recoveredD.ok && recoveredD.value && "status" in recoveredD.value);

  const order2 = await f.placeOrder(3000n);
  const taggedKey = "pp-tagged-ext-" + randomUUID();
  f.fake.fault("503", /\/refund$/);
  assert.equal((await f.freshGateway().refund({ key: taggedKey, paymentId: order2.captureId, amount: { currency: "CAD", minor: 1000n } }, call)).ok, false);

  const extRes = await f.fake.fetch(`https://api-m.sandbox.paypal.com/v1/oauth2/token`, {
    method: "POST",
    headers: {
      authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const extToken = (await extRes.json() as { access_token: string }).access_token;
  const authAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: f.merchantRef })).toString("base64url") + ".";
  const extRefundRes = await f.fake.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${order2.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${extToken}`,
      "paypal-auth-assertion": authAssertion,
      "paypal-request-id": "merchant-dashboard-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({ amount: { currency_code: "CAD", value: "10.00" } }),
  });
  assert.equal(extRefundRes.status, 201);
  const extRefund = await extRefundRes.json() as { id: string };

  const taggedRefused = await f.freshGateway().findOperation(taggedKey, call);
  assert.deepEqual(taggedRefused, {
    ok: false,
    error: { kind: "provider", code: "conflict", unknown: true, reason: "ambiguous_refund" },
  });
  const [taggedOp] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, taggedKey)));
  assert.equal(taggedOp.state, "unknown");
  assert.equal(taggedOp.remoteId, null);
  assert.equal(taggedOp.lastErrorCode, PAYPAL_AMBIGUOUS_REFUND_ERROR);
  assert.equal(taggedOp.nextDueAt, null);
  const [taggedCandidates] = await f.adminDb.select().from(paymentSnapshots)
    .where(and(eq(paymentSnapshots.orgId, f.orgId), eq(paymentSnapshots.id, paypalAmbiguousCandidatesSnapshotId(taggedOp.requestDigest))));
  assert.ok(taggedCandidates);
  assert.deepEqual(
    ((taggedCandidates.money as { candidates: { id: string }[] }).candidates).map(c => c.id),
    [extRefund.id],
  );

  const order3 = await f.placeOrder(3000n);
  const legacyKey1 = "pp-legacy-1-" + randomUUID();
  const legacyKey2 = "pp-legacy-2-" + randomUUID();
  const legacyReq1 = { paymentId: order3.captureId, amount: { currency: "CAD", minor: "1000" } };
  const legacyDigest1 = paypalOperationDigest(f.route, "refund", legacyKey1, legacyReq1);
  const legacyReq2 = { paymentId: order3.captureId, amount: { currency: "CAD", minor: "1000" } };
  const legacyDigest2 = paypalOperationDigest(f.route, "refund", legacyKey2, legacyReq2);
  const legacyAt = new Date(f.now());
  await f.adminDb.insert(paymentSnapshots).values([
    { orgId: f.orgId, id: paypalRequestSnapshotId(legacyDigest1), money: { operation: "refund", ...legacyReq1 }, currency: "CAD", lines: [], tax: {}, createdAt: legacyAt },
    { orgId: f.orgId, id: paypalRequestSnapshotId(legacyDigest2), money: { operation: "refund", ...legacyReq2 }, currency: "CAD", lines: [], tax: {}, createdAt: legacyAt },
  ]);
  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.orgId, paymentProvider: "paypal", providerAccountId: f.route.accountId, merchantAccountId: f.route.merchantAccountId,
      operationKey: legacyKey1, operation: "refund", requestDigest: legacyDigest1, state: "unknown", createdAt: legacyAt, updatedAt: legacyAt,
    },
    {
      orgId: f.orgId, paymentProvider: "paypal", providerAccountId: f.route.accountId, merchantAccountId: f.route.merchantAccountId,
      operationKey: legacyKey2, operation: "refund", requestDigest: legacyDigest2, state: "unknown", createdAt: legacyAt, updatedAt: legacyAt,
    },
  ]);

  const legacyExtRes = await f.fake.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${order3.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${extToken}`,
      "paypal-auth-assertion": authAssertion,
      "paypal-request-id": "legacy-untagged-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({ amount: { currency_code: "CAD", value: "10.00" } }),
  });
  assert.equal(legacyExtRes.status, 201);
  const legacyRefund = await legacyExtRes.json() as { id: string };

  const ambiguous = await f.freshGateway().findOperation(legacyKey1, call);
  assert.deepEqual(ambiguous, {
    ok: false,
    error: { kind: "provider", code: "conflict", unknown: true, reason: "ambiguous_refund" },
  });

  await f.adminDb.update(providerOperations)
    .set({ lastErrorCode: null, nextDueAt: new Date(f.now() - 1000) })
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, legacyKey1)));
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 1_000));
  const [legacyOp1] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, legacyKey1)));
  assert.equal(legacyOp1.remoteId, null);
  assert.equal(legacyOp1.lastErrorCode, PAYPAL_AMBIGUOUS_REFUND_ERROR);
  assert.equal(legacyOp1.nextDueAt, null);

  await f.adminDb.update(providerOperations)
    .set({ state: "refused", lastErrorCode: "provider:invalid", nextDueAt: null })
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, legacyKey2)));
  const parkedSingle = await f.freshGateway().findOperation(legacyKey1, call);
  assert.deepEqual(parkedSingle, {
    ok: false,
    error: { kind: "provider", code: "conflict", unknown: true, reason: "ambiguous_refund" },
  });
  const [legacyOp1StillParked] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, legacyKey1)));
  assert.equal(legacyOp1StillParked.state, "unknown");
  assert.equal(legacyOp1StillParked.remoteId, null);
  assert.equal(legacyOp1StillParked.lastErrorCode, PAYPAL_AMBIGUOUS_REFUND_ERROR);
  assert.equal(legacyOp1StillParked.nextDueAt, null);
  const [legacyCandidates] = await f.adminDb.select().from(paymentSnapshots)
    .where(and(eq(paymentSnapshots.orgId, f.orgId), eq(paymentSnapshots.id, paypalAmbiguousCandidatesSnapshotId(legacyOp1StillParked.requestDigest))));
  assert.deepEqual(
    ((legacyCandidates?.money as { candidates: { id: string }[] } | undefined)?.candidates ?? []).map(c => c.id),
    [legacyRefund.id],
  );
  const auditedLegacy = await resolveAmbiguousPayPalRefund(f.freshGateway(), {
    operationKey: legacyKey1,
    refundId: legacyRefund.id,
    actor: "ops@merchant.test",
    reason: "Verified legacy untagged refund in PayPal dashboard",
  });
  assert.ok(auditedLegacy.ok && auditedLegacy.value.id === legacyRefund.id);

  const order4 = await f.placeOrder(3000n);
  const lateKey = "pp-legacy-late-" + randomUUID();
  const lateReq = { paymentId: order4.captureId, amount: { currency: "CAD", minor: "1000" } };
  const lateDigest = paypalOperationDigest(f.route, "refund", lateKey, lateReq);
  const lateOpAt = new Date(f.now());
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.orgId, id: paypalRequestSnapshotId(lateDigest), money: { operation: "refund", ...lateReq }, currency: "CAD", lines: [], tax: {}, createdAt: lateOpAt,
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.orgId, paymentProvider: "paypal", providerAccountId: f.route.accountId, merchantAccountId: f.route.merchantAccountId,
    operationKey: lateKey, operation: "refund", requestDigest: lateDigest, state: "unknown", createdAt: lateOpAt, updatedAt: lateOpAt,
  });
  f.advanceClock(20 * 60_000);
  const lateExtRes = await f.fake.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${order4.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${extToken}`,
      "paypal-auth-assertion": authAssertion,
      "paypal-request-id": "late-ext-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({ amount: { currency_code: "CAD", value: "10.00" } }),
  });
  assert.equal(lateExtRes.status, 201);
  const lateRefund = await lateExtRes.json() as { id: string };
  const lateFind = await f.freshGateway().findOperation(lateKey, call);
  assert.deepEqual(lateFind, {
    ok: false,
    error: { kind: "provider", code: "conflict", unknown: true, reason: "ambiguous_refund" },
  });
  const manualBound = await resolveAmbiguousPayPalRefund(f.freshGateway(), {
    operationKey: lateKey,
    refundId: lateRefund.id,
    actor: "ops@merchant.test",
    reason: "Confirmed late refund in PayPal dashboard",
  });
  assert.ok(manualBound.ok && manualBound.value.id === lateRefund.id);
});

test("PG18: PAYMENT.CAPTURE.REVERSED settles a matching refund via up-link parent capture and handles direct capture reversals", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p15_reversed");

  const order1 = await f.placeOrder(2500n);
  f.fake.nextRefundStatus = "PENDING";
  const pendingRes = await f.postRefund(order1.orderId, { amountMinor: 1000, reason: "Pending refund reversed" });
  assert.equal(pendingRes.status, 201);
  const refundId = pendingRes.json.refund.id;
  f.fake.setRefundStatus(refundId, "FAILED");

  const reversedRefund = await f.deliverWebhook("PAYMENT.CAPTURE.REVERSED", {
    id: refundId,
    amount: { currency_code: "CAD", value: "10.00" },
    links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${order1.captureId}?source=webhook` }],
  });
  assert.equal(reversedRefund.body.receipt, "received");

  const [refundRow] = await f.adminDb.select().from(refunds)
    .where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, refundId)));
  assert.equal(refundRow.status, "failed");

  const [opRow] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.remoteId, refundId)));
  assert.equal(opRow.nextDueAt, null);
  const foundOp = await f.freshGateway().findOperation(opRow.operationKey, call);
  assert.ok(foundOp.ok && foundOp.value && "status" in foundOp.value && foundOp.value.status === "failed");

  const [order1After] = await f.adminDb.select().from(orders).where(eq(orders.id, order1.orderId));
  assert.equal(order1After.refundedMinor, 0n);
  assert.match(order1After.attentionReason ?? "", new RegExp(`PayPal capture ${order1.captureId} reversed`));

  const fullRetry = await f.postRefund(order1.orderId, { amountMinor: 2500, reason: "Refund after reversal" });
  assert.equal(fullRetry.status, 201, JSON.stringify(fullRetry.json));
  assert.equal(fullRetry.json.refund.status, "succeeded");

  const order2 = await f.placeOrder(2500n);
  const capture2 = f.fake.captures.get(order2.captureId)!;
  const directReversal = await f.deliverWebhook(
    "PAYMENT.CAPTURE.REVERSED",
    { ...capture2, payee: { merchant_id: f.merchantRef } },
    randomUUID(),
    { omitDefaultPayer: true },
  );
  assert.equal(directReversal.body.receipt, "received");
  const [order2After] = await f.adminDb.select().from(orders).where(eq(orders.id, order2.orderId));
  assert.match(order2After.attentionReason ?? "", new RegExp(`PayPal capture ${order2.captureId} reversed`));
});

test("PG18: PayPal checkout sends SET_PROVIDED_ADDRESS / NO_SHIPPING, preserves address across recovery and restart, and refuses mismatched addresses before and after capture", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p11_shipping");
  const checkoutApp = testApp(f.adminDb, f.deps);

  const shippingAddress = {
    name: "Alice Buyer",
    address1: "123 King St W",
    address2: "Unit 5",
    city: "Toronto",
    provinceCode: "ON",
    zip: "M5H 1A1",
    countryCode: "CA",
  };
  const lostKey = "pp-ship-recover-" + randomUUID();
  const shipPurchase: Purchase = {
    key: lostKey,
    checkoutId: randomUUID(),
    snapshotId: "snap-ship",
    method: "paypal",
    capture: "auto",
    amount: { currency: "CAD", minor: 2500n },
    returnUrl: "https://shop.example/return",
    shippingRequired: true,
    shippingAddress,
  };
  f.fake.fault("timeout", /\/v2\/checkout\/orders$/);
  const timedOut = await f.getGateway().createSession(shipPurchase, call);
  assert.equal(timedOut.ok, false);
  assert.equal(f.fake.orders.size, 1);

  const recovered = await f.freshGateway().findOperation(lostKey, call);
  assert.ok(recovered.ok && recovered.value && "sessionId" in recovered.value && recovered.value.sessionId);
  assert.equal(f.fake.orders.size, 1);
  const recoveredOrder = f.fake.orders.get(recovered.value.sessionId)!;
  assert.equal(recoveredOrder.shipping_preference, "SET_PROVIDED_ADDRESS");
  assert.equal(recoveredOrder.purchase_units[0].shipping?.address?.postal_code, "M5H 1A1");

  f.fake.approve(recovered.value.sessionId, {
    shipping: {
      address: {
        address_line_1: "777 Tampered Blvd",
        admin_area_2: "Montreal",
        admin_area_1: "QC",
        postal_code: "H3A 1A1",
        country_code: "CA",
      },
    },
  });
  const capturesBeforeMismatch = f.fake.captures.size;
  const mismatchConfirm = await f.freshGateway().confirm({
    key: "pp-conf-mismatch-" + randomUUID(),
    sessionId: recovered.value.sessionId,
    token: recovered.value.sessionId,
  }, call);
  assert.equal(mismatchConfirm.ok, false);
  assert.deepEqual(!mismatchConfirm.ok && mismatchConfirm.error, {
    kind: "provider",
    code: "conflict",
    unknown: false,
    reason: "shipping_address_mismatch",
  });
  assert.equal(f.fake.captures.size, capturesBeforeMismatch);

  const postCaptureKey = "pp-post-cap-" + randomUUID();
  const postSession = await f.freshGateway().createSession({
    ...shipPurchase,
    key: "pp-post-sess-" + randomUUID(),
    checkoutId: randomUUID(),
  }, call);
  assert.ok(postSession.ok);
  f.fake.approve(postSession.value.id);
  const omitCaptureResponseFetch: typeof fetch = async (input, init) => {
    const res = await f.fake.fetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/capture") && res.ok) {
      const body = await res.json() as { purchase_units: { shipping?: object }[] };
      body.purchase_units[0].shipping = {};
      return Response.json(body, { status: res.status });
    }
    return res;
  };
  const postGateway = createPayPalGateway(
    f.route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", merchantId: f.merchantRef, fetch: omitCaptureResponseFetch, now: f.now }),
    { db: f.appDb, now: f.now },
  );
  const postResult = await postGateway.confirm({ key: postCaptureKey, sessionId: postSession.value.id, token: postSession.value.id }, call);
  assert.deepEqual(postResult, {
    ok: false,
    error: { kind: "provider", code: "conflict", unknown: true, reason: "shipping_address_mismatch_after_capture" },
  });
  const capturedId = f.fake.orders.get(postSession.value.id)!.purchase_units[0].payments!.captures![0].id;
  const [postOp] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, postCaptureKey)));
  assert.equal(postOp.state, "unknown");
  assert.equal(postOp.remoteId, capturedId);
  assert.equal(postOp.lastErrorCode, PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING);
  assert.ok(postOp.nextDueAt);

  const [postObs] = await f.adminDb.select().from(paymentSnapshots)
    .where(and(eq(paymentSnapshots.orgId, f.orgId), eq(paymentSnapshots.id, paypalPostCaptureObservationSnapshotId(postOp.requestDigest))));
  assert.ok(postObs);

  const retryWhileReconciling = await postGateway.confirm({ key: postCaptureKey, sessionId: postSession.value.id, token: postSession.value.id }, call);
  assert.deepEqual(retryWhileReconciling, {
    ok: false,
    error: { kind: "provider", code: "conflict", unknown: true, reason: "shipping_address_mismatch_after_capture" },
  });

  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 1_000));
  const [postOpAfterPoll] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, postCaptureKey)));
  assert.equal(postOpAfterPoll.state, "confirmed");
  assert.equal(postOpAfterPoll.remoteId, capturedId);
  assert.equal(postOpAfterPoll.lastErrorCode, null);
  assert.equal(postOpAfterPoll.nextDueAt, null);

  const timedOutMismatchKey = "pp-timeout-mismatch-" + randomUUID();
  const timedOutSession = await f.freshGateway().createSession({
    ...shipPurchase,
    key: "pp-timeout-sess-" + randomUUID(),
    checkoutId: randomUUID(),
  }, call);
  assert.ok(timedOutSession.ok);
  f.fake.approve(timedOutSession.value.id);
  f.fake.fault("timeout", /\/capture$/);
  const timedOutConfirm = await f.freshGateway().confirm({
    key: timedOutMismatchKey,
    sessionId: timedOutSession.value.id,
    token: timedOutSession.value.id,
  }, call);
  assert.equal(timedOutConfirm.ok, false);
  const timedOutCaptureId = f.fake.orders.get(timedOutSession.value.id)!.purchase_units[0].payments!.captures![0].id;
  f.fake.orders.get(timedOutSession.value.id)!.purchase_units[0].shipping = {
    address: {
      address_line_1: "123 King St W",
      address_line_2: "Wrong Unit",
      admin_area_2: "Toronto",
      admin_area_1: "ON",
      postal_code: "M5H 1A1",
      country_code: "CA",
    },
  };
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 1_000));
  const [timedOutOpAfterPoll] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, timedOutMismatchKey)));
  assert.equal(timedOutOpAfterPoll.state, "unknown");
  assert.equal(timedOutOpAfterPoll.remoteId, timedOutCaptureId);
  assert.equal(timedOutOpAfterPoll.lastErrorCode, PAYPAL_POST_CAPTURE_MISMATCH_ERROR);
  assert.equal(timedOutOpAfterPoll.nextDueAt, null);

  const cartShip = await newCart(
    f.shop,
    [{ variant: f.shop.B, quantity: 1 }],
    [],
    "ship@example.org",
    { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" },
  );
  const shipPageRes = await checkoutApp.request(`/checkouts/cn/${cartShip.token}?key=${cartShip.key}`);
  const shipHtml = await shipPageRes.text();
  assert.equal(shipPageRes.status, 200, shipHtml.slice(0, 400));
  const shipSessionId = /data-session-id="([^"]+)"/.exec(shipHtml)![1];
  const shipRevision = /data-revision="([^"]+)"/.exec(shipHtml)![1];
  const shipOrder = f.fake.orders.get(shipSessionId)!;
  assert.equal(shipOrder.shipping_preference, "SET_PROVIDED_ADDRESS");
  assert.equal(shipOrder.purchase_units[0].shipping?.name?.full_name, "Sam Buyer");
  assert.equal(shipOrder.purchase_units[0].shipping?.address?.address_line_1, "1 Main St");
  assert.equal(shipOrder.purchase_units[0].shipping?.address?.country_code, "CA");

  f.fake.approve(shipSessionId);
  const shipConfirm = await checkoutApp.request(`/checkouts/cn/${cartShip.token}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
    body: JSON.stringify({ key: cartShip.key, sessionId: shipSessionId, revision: shipRevision, orderID: shipSessionId, email: "ship@example.org" }),
  });
  assert.equal(shipConfirm.status, 200, await shipConfirm.text());

  const cartMismatch = await newCart(
    f.shop,
    [{ variant: f.shop.B, quantity: 1 }],
    [],
    "mismatch@example.org",
    { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", lastName: "Buyer" },
  );
  const mismatchPage = await (await checkoutApp.request(`/checkouts/cn/${cartMismatch.token}?key=${cartMismatch.key}`)).text();
  const mismatchSessionId = /data-session-id="([^"]+)"/.exec(mismatchPage)![1];
  const mismatchRevision = /data-revision="([^"]+)"/.exec(mismatchPage)![1];
  f.fake.approve(mismatchSessionId, {
    shipping: {
      address: {
        address_line_1: "999 Wrong St",
        admin_area_2: "Vancouver",
        admin_area_1: "BC",
        postal_code: "V6B 1A1",
        country_code: "CA",
      },
    },
  });
  const ordersBeforeMismatch = (await f.adminDb.select({ id: orders.id }).from(orders)).length;
  const mismatchConfirmRes = await checkoutApp.request(`/checkouts/cn/${cartMismatch.token}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
    body: JSON.stringify({
      key: cartMismatch.key,
      sessionId: mismatchSessionId,
      revision: mismatchRevision,
      orderID: mismatchSessionId,
      email: "mismatch@example.org",
    }),
  });
  assert.equal(mismatchConfirmRes.status, 402);
  assert.equal((await f.adminDb.select({ id: orders.id }).from(orders)).length, ordersBeforeMismatch);

  const digitalProductId = randomUUIDv7();
  const digitalVariantId = randomUUIDv7();
  await f.adminDb.insert(products).values({
    orgId: f.orgId, id: digitalProductId, legacyId: 300n, handle: "ebook", title: "Digital Ebook", isGiftCard: false,
  });
  await f.adminDb.insert(variants).values({
    orgId: f.orgId, id: digitalVariantId, legacyId: 301n, productId: digitalProductId, title: "PDF",
    position: 1, priceMinor: 1500n, currency: "CAD", inventoryTracked: false, requiresShipping: false,
  });
  const cartDigital = await newCart(
    f.shop,
    [{ variant: { gid: "gid://shopify/ProductVariant/301" }, quantity: 1 }],
    [],
    "digital@example.org",
  );
  const digPageRes = await checkoutApp.request(`/checkouts/cn/${cartDigital.token}?key=${cartDigital.key}`);
  const digHtml = await digPageRes.text();
  assert.equal(digPageRes.status, 200, digHtml.slice(0, 400));
  const digSessionId = /data-session-id="([^"]+)"/.exec(digHtml)![1];
  const digOrder = f.fake.orders.get(digSessionId)!;
  assert.equal(digOrder.shipping_preference, "NO_SHIPPING");
  assert.equal(digOrder.purchase_units[0].shipping, undefined);
});

test("PG18: NEW P0-1 PayPal post-capture/post-authorization address mismatch never declines or releases checkout across omitted, changed, pending, manual auth, webhook race, and restart", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p01_post_capture");
  let responseMutator: ((url: string, body: { purchase_units: { shipping?: object }[] }) => void) | undefined;
  const wrappedFetch: typeof fetch = async (input, init) => {
    const res = await f.fake.fetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (responseMutator && (url.endsWith("/capture") || url.endsWith("/authorize")) && res.ok) {
      const body = await res.json() as { purchase_units: { shipping?: object }[] };
      responseMutator(url, body);
      return Response.json(body, { status: res.status });
    }
    return res;
  };
  const makeWrappedGateway = () => createPayPalGateway(
    f.route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", merchantId: f.merchantRef, fetch: wrappedFetch, now: f.now }),
    { db: f.appDb, now: f.now },
  );
  const checkoutApp = testApp(f.adminDb, {
    ...f.deps,
    registry: () => new Map([[f.childId, makeWrappedGateway()]]),
  });

  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  const cart1 = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], "omitted@example.org", addr);
  const html1 = await (await checkoutApp.request(`/checkouts/cn/${cart1.token}?key=${cart1.key}`)).text();
  const sess1 = /data-session-id="([^"]+)"/.exec(html1)![1];
  const rev1 = /data-revision="([^"]+)"/.exec(html1)![1];
  f.fake.approve(sess1);
  responseMutator = (_url, body) => { body.purchase_units[0].shipping = {}; };
  const confirm1 = await checkoutApp.request(`/checkouts/cn/${cart1.token}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
    body: JSON.stringify({ key: cart1.key, sessionId: sess1, revision: rev1, orderID: sess1, email: "omitted@example.org" }),
  });
  responseMutator = undefined;
  assert.equal(confirm1.status, 200);
  assert.deepEqual(await confirm1.json(), { state: "pending" });

  const cap1Id = f.fake.orders.get(sess1)!.purchase_units[0].payments!.captures![0].id;
  const [chk1Before] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sess1)));
  assert.equal(chk1Before.status, "open");
  assert.equal(chk1Before.providerPaymentId, cap1Id);
  const res1Before = await f.adminDb.select().from(inventoryReservations).where(and(eq(inventoryReservations.orgId, f.orgId), eq(inventoryReservations.checkoutId, chk1Before.id)));
  assert.equal(res1Before[0].status, "active");

  await drainProviderEvents(f.appDb, { scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]) }, f.orgId);
  const orders1AfterPoll = await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk1Before.id)));
  assert.equal(orders1AfterPoll.length, 1);
  assert.equal(orders1AfterPoll[0].financialStatus, "paid");
  assert.equal(orders1AfterPoll[0].providerChargeId, cap1Id);

  const cap1Resource = f.fake.captures.get(cap1Id)!;
  await f.deliverWebhook("PAYMENT.CAPTURE.COMPLETED", { ...cap1Resource, payee: { merchant_id: f.merchantRef } }, randomUUID(), { omitDefaultPayer: true });
  const orders1AfterWebhook = await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk1Before.id)));
  assert.equal(orders1AfterWebhook.length, 1);

  const cart2 = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], "changed@example.org", addr);
  const html2 = await (await checkoutApp.request(`/checkouts/cn/${cart2.token}?key=${cart2.key}`)).text();
  const sess2 = /data-session-id="([^"]+)"/.exec(html2)![1];
  const rev2 = /data-revision="([^"]+)"/.exec(html2)![1];
  f.fake.approve(sess2);
  const tamperedShipping = {
    address: { address_line_1: "999 Changed Rd", admin_area_2: "Montreal", admin_area_1: "QC", postal_code: "H3A 1A1", country_code: "CA" },
  };
  responseMutator = (_url, body) => {
    f.fake.orders.get(sess2)!.purchase_units[0].shipping = tamperedShipping;
    body.purchase_units[0].shipping = tamperedShipping;
  };
  const confirm2 = await checkoutApp.request(`/checkouts/cn/${cart2.token}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
    body: JSON.stringify({ key: cart2.key, sessionId: sess2, revision: rev2, orderID: sess2, email: "changed@example.org" }),
  });
  responseMutator = undefined;
  assert.equal(confirm2.status, 200);
  assert.deepEqual(await confirm2.json(), { state: "pending" });

  const cap2Id = f.fake.orders.get(sess2)!.purchase_units[0].payments!.captures![0].id;
  const [chk2] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sess2)));
  assert.equal(chk2.status, "open");
  assert.equal(chk2.providerPaymentId, cap2Id);

  const cap2Resource = f.fake.captures.get(cap2Id)!;
  await f.deliverWebhook("PAYMENT.CAPTURE.COMPLETED", { ...cap2Resource, payee: { merchant_id: f.merchantRef } }, randomUUID(), { omitDefaultPayer: true });
  assert.equal((await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk2.id)))).length, 0);

  await drainProviderEvents(f.appDb, { scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]) }, f.orgId);
  const [op2] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, `paypal_confirm_${chk2.id}`)));
  assert.equal(op2.state, "unknown");
  assert.equal(op2.remoteId, cap2Id);
  assert.equal(op2.lastErrorCode, PAYPAL_POST_CAPTURE_MISMATCH_ERROR);
  assert.equal(op2.nextDueAt, null);
  const [chk2After] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.id, chk2.id)));
  assert.equal(chk2After.status, "open");
  const [res2After] = await f.adminDb.select().from(inventoryReservations).where(and(eq(inventoryReservations.orgId, f.orgId), eq(inventoryReservations.checkoutId, chk2.id)));
  assert.equal(res2After.status, "active");

  const cart3 = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], "pendingcap@example.org", addr);
  const html3 = await (await checkoutApp.request(`/checkouts/cn/${cart3.token}?key=${cart3.key}`)).text();
  const sess3 = /data-session-id="([^"]+)"/.exec(html3)![1];
  const rev3 = /data-revision="([^"]+)"/.exec(html3)![1];
  f.fake.approve(sess3);
  f.fake.nextCaptureStatus = "PENDING";
  responseMutator = (_url, body) => { body.purchase_units[0].shipping = {}; };
  const confirm3 = await checkoutApp.request(`/checkouts/cn/${cart3.token}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
    body: JSON.stringify({ key: cart3.key, sessionId: sess3, revision: rev3, orderID: sess3, email: "pendingcap@example.org" }),
  });
  responseMutator = undefined;
  assert.equal(confirm3.status, 200);
  assert.deepEqual(await confirm3.json(), { state: "pending" });

  const cap3Id = f.fake.orders.get(sess3)!.purchase_units[0].payments!.captures![0].id;
  const [chk3] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sess3)));
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 1_000));
  const [op3Pending] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, `paypal_confirm_${chk3.id}`)));
  assert.equal(op3Pending.state, "unknown");
  assert.equal(op3Pending.remoteId, cap3Id);
  assert.equal(op3Pending.lastErrorCode, PAYPAL_CAPTURE_PENDING_ERROR);
  assert.ok(op3Pending.nextDueAt);
  assert.equal((await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk3.id)))).length, 0);

  f.fake.setCaptureStatus(cap3Id, "COMPLETED");
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(op3Pending.nextDueAt!.getTime() + 1_000));
  const orders3 = await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk3.id)));
  assert.equal(orders3.length, 1);
  assert.equal(orders3[0].financialStatus, "paid");

  await f.adminDb.update(shops).set({ captureMethod: "manual" }).where(eq(shops.orgId, f.orgId));
  const cart4 = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], "manualauth@example.org", addr);
  const html4 = await (await checkoutApp.request(`/checkouts/cn/${cart4.token}?key=${cart4.key}`)).text();
  const sess4 = /data-session-id="([^"]+)"/.exec(html4)![1];
  const rev4 = /data-revision="([^"]+)"/.exec(html4)![1];
  f.fake.approve(sess4);
  responseMutator = (_url, body) => { body.purchase_units[0].shipping = {}; };
  const confirm4 = await checkoutApp.request(`/checkouts/cn/${cart4.token}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
    body: JSON.stringify({ key: cart4.key, sessionId: sess4, revision: rev4, orderID: sess4, email: "manualauth@example.org" }),
  });
  responseMutator = undefined;
  assert.equal(confirm4.status, 200);
  assert.deepEqual(await confirm4.json(), { state: "pending" });

  const auth4Id = f.fake.orders.get(sess4)!.purchase_units[0].payments!.authorizations![0].id;
  const [chk4] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sess4)));
  assert.equal(chk4.status, "open");
  assert.equal(chk4.providerPaymentId, auth4Id);

  await drainProviderEvents(f.appDb, { scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]) }, f.orgId);
  const orders4 = await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk4.id)));
  assert.equal(orders4.length, 1);
  assert.equal(orders4[0].financialStatus, "authorized");
  assert.equal(orders4[0].providerPaymentId, auth4Id);
});

test("PG18: P0-4 recovers historical pre-upgrade pending PayPal refunds with next_due_at=NULL and externally originated PAYMENT.REFUND.PENDING webhooks without re-issuing refund writes", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p04_historical_and_ext");

  const order1 = await f.placeOrder(2500n);
  f.fake.nextRefundStatus = "PENDING";
  const res1 = await f.postRefund(order1.orderId, { amountMinor: 1000, reason: "Pre-upgrade pending refund" });
  assert.equal(res1.status, 201);
  const histRefundId = res1.json.refund.id;

  await f.adminDb.update(providerOperations)
    .set({ nextDueAt: null })
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.remoteId, histRefundId)));
  const [before0946] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.remoteId, histRefundId)));
  assert.equal(before0946.state, "confirmed");
  assert.equal(before0946.nextDueAt, null);

  const sql0946 = readFileSync(new URL("../../db/0946_paypal_pending_refund_reconciliation.sql", import.meta.url), "utf8");
  const backfillMatch = /DO \$backfill\$[\s\S]*?\$backfill\$;/.exec(sql0946);
  assert.ok(backfillMatch, "0946 backfill DO block must exist");
  await f.pool.query(backfillMatch[0]);

  const [after0946] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.remoteId, histRefundId)));
  assert.ok(after0946.nextDueAt, "0946 migration must backfill next_due_at on historical pending PayPal refund");

  f.fake.setRefundStatus(histRefundId, "COMPLETED");
  const refundWritesBeforeHist = f.fake.requests.filter(r => r.method === "POST" && /\/refund$/.test(new URL(r.url).pathname)).length;
  await drainProviderEvents(f.appDb, {
    scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]),
  }, f.orgId);
  const refundWritesAfterHist = f.fake.requests.filter(r => r.method === "POST" && /\/refund$/.test(new URL(r.url).pathname)).length;
  assert.equal(refundWritesAfterHist, refundWritesBeforeHist, "recovery must NEVER re-issue a PayPal refund write");

  const [histRefundRow] = await f.adminDb.select().from(refunds)
    .where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, histRefundId)));
  assert.equal(histRefundRow.status, "succeeded");
  const [order1Done] = await f.adminDb.select().from(orders).where(eq(orders.id, order1.orderId));
  assert.equal(order1Done.refundedMinor, 1000n);
  assert.equal(order1Done.financialStatus, "partially_refunded");

  const order2 = await f.placeOrder(2500n);
  const tokRes = await f.fake.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: {
      authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const accessToken = (await tokRes.json() as { access_token: string }).access_token;
  const authAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: f.merchantRef })).toString("base64url") + ".";
  f.fake.nextRefundStatus = "PENDING";
  const extCreateRes = await f.fake.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${order2.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "paypal-auth-assertion": authAssertion,
      "paypal-request-id": "external-dashboard-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({ amount: { currency_code: "CAD", value: "12.00" } }),
  });
  assert.equal(extCreateRes.status, 201);
  const extRefundResource = await extCreateRes.json() as { id: string };
  const extRefundId = extRefundResource.id;

  await f.deliverWebhook("PAYMENT.REFUND.PENDING", f.fake.refunds.get(extRefundId)!);
  const [extRefundPending] = await f.adminDb.select().from(refunds)
    .where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, extRefundId)));
  assert.equal(extRefundPending.status, "pending");
  const opsBeforeExtPoll = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.remoteId, extRefundId)));
  assert.equal(opsBeforeExtPoll.length, 0, "external pending refund webhook creates no outbound refund operation");

  const refundWritesBeforeExt = f.fake.requests.filter(r => r.method === "POST" && /\/refund$/.test(new URL(r.url).pathname)).length;
  await drainProviderEvents(f.appDb, {
    scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]),
  }, f.orgId);
  const [extStillPending] = await f.adminDb.select().from(refunds)
    .where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, extRefundId)));
  assert.equal(extStillPending.status, "pending");

  f.fake.setRefundStatus(extRefundId, "COMPLETED");
  await f.adminDb.update(providerOperations)
    .set({ nextDueAt: new Date(Date.now() - 1_000) })
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.remoteId, extRefundId)));
  await drainProviderEvents(f.appDb, {
    scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]),
  }, f.orgId);
  const refundWritesAfterExt = f.fake.requests.filter(r => r.method === "POST" && /\/refund$/.test(new URL(r.url).pathname)).length;
  assert.equal(refundWritesAfterExt, refundWritesBeforeExt, "external pending refund polling must NEVER re-issue a PayPal refund write");

  const [extRefundDone] = await f.adminDb.select().from(refunds)
    .where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, extRefundId)));
  assert.equal(extRefundDone.status, "succeeded");
  const [order2Done] = await f.adminDb.select().from(orders).where(eq(orders.id, order2.orderId));
  assert.equal(order2Done.refundedMinor, 1200n);
  assert.equal(order2Done.financialStatus, "partially_refunded");

  const extSnaps = await f.adminDb.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, f.orgId),
    inArray(paymentSnapshots.id, [
      paypalExternalRefundSnapshotId(f.route, extRefundId, "pending"),
      paypalExternalRefundSnapshotId(f.route, extRefundId, "succeeded"),
    ]),
  ));
  assert.equal(extSnaps.length, 2, "both pending and succeeded external refund observations must be durably appended");
});

test("PG18: HIGH #3 PayPal PAYMENT.CAPTURE.COMPLETED racing in-flight confirm() (state='sent') never bypasses frozen shipping verification", async (t) => {
  const f = await paypalRefundFixture(t, "pp_h3_webhook_race");
  const checkoutApp = testApp(f.adminDb, f.deps);
  const frozenAddr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  // 1. Mismatched address: webhook arrives while confirm() is in-flight (state = 'sent')
  const cartMismatch = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], "race-mismatch@example.org", frozenAddr);
  const htmlMismatch = await (await checkoutApp.request(`/checkouts/cn/${cartMismatch.token}?key=${cartMismatch.key}`)).text();
  const sessMismatch = /data-session-id="([^"]+)"/.exec(htmlMismatch)![1];
  const [chkMismatch] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sessMismatch)));

  f.fake.approve(sessMismatch, {
    shipping: {
      address: {
        address_line_1: "888 Tampered Ave",
        admin_area_2: "Vancouver",
        admin_area_1: "BC",
        postal_code: "V6B 1A1",
        country_code: "CA",
      },
    },
  });
  // Capture completes remotely at PayPal while local confirm() is still in-flight (state='sent').
  const remoteClient = new PayPalClient({ clientId: "platform", clientSecret: "test-only", merchantId: f.merchantRef, fetch: f.fake.fetch, now: f.now });
  const directCap = await remoteClient.captureOrder(sessMismatch, randomUUID(), call);
  assert.ok(directCap.ok);
  const capMismatch = directCap.value.purchase_units[0].payments!.captures![0];

  const confirmKey = `paypal_confirm_${chkMismatch.id}`;
  const confirmDigest = paypalOperationDigest(f.route, "confirm", confirmKey, { sessionId: sessMismatch });
  const startedAt = new Date(f.now());
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.orgId,
    id: paypalRequestSnapshotId(confirmDigest),
    money: { operation: "confirm", sessionId: sessMismatch },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: startedAt,
  }).onConflictDoNothing();
  await f.adminDb.insert(providerOperations).values({
    orgId: f.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    operationKey: confirmKey,
    operation: "confirm",
    requestDigest: confirmDigest,
    state: "sent",
    attemptFence: 1,
    leaseUntil: new Date(f.now() + 30_000),
    createdAt: startedAt,
    updatedAt: startedAt,
  });

  // Deliver PAYMENT.CAPTURE.COMPLETED while confirm() is in-flight!
  await f.deliverWebhook("PAYMENT.CAPTURE.COMPLETED", { ...capMismatch, payee: { merchant_id: f.merchantRef } }, randomUUID(), { omitDefaultPayer: true });

  // Webhook MUST NOT create an order or flip ops to confirmed!
  assert.equal((await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chkMismatch.id)))).length, 0);
  const [opAfterHook] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, confirmKey)));
  assert.equal(opAfterHook.state, "unknown");
  assert.equal(opAfterHook.remoteId, capMismatch.id);
  assert.equal(opAfterHook.lastErrorCode, PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING);
  assert.ok(opAfterHook.nextDueAt);

  // Recovery worker runs getOrder, detects the tampered address, parks for manual resolution, and still creates NO order.
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 1_000));
  assert.equal((await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chkMismatch.id)))).length, 0);
  const [opAfterPoll] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, confirmKey)));
  assert.equal(opAfterPoll.state, "unknown");
  assert.equal(opAfterPoll.remoteId, capMismatch.id);
  assert.equal(opAfterPoll.lastErrorCode, PAYPAL_POST_CAPTURE_MISMATCH_ERROR);
  assert.equal(opAfterPoll.nextDueAt, null);
  const [chkMismatchAfter] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.id, chkMismatch.id)));
  assert.equal(chkMismatchAfter.status, "open");
  assert.equal(chkMismatchAfter.providerPaymentId, capMismatch.id);
  const [resMismatchAfter] = await f.adminDb.select().from(inventoryReservations)
    .where(and(eq(inventoryReservations.orgId, f.orgId), eq(inventoryReservations.checkoutId, chkMismatch.id)));
  assert.equal(resMismatchAfter.status, "active");

  // 2. Matching address: webhook racing in-flight confirm() defers to getOrder recovery, which verifies shipping and places the order cleanly.
  const cartMatch = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], "race-match@example.org", frozenAddr);
  const htmlMatch = await (await checkoutApp.request(`/checkouts/cn/${cartMatch.token}?key=${cartMatch.key}`)).text();
  const sessMatch = /data-session-id="([^"]+)"/.exec(htmlMatch)![1];
  const [chkMatch] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sessMatch)));

  f.fake.approve(sessMatch);
  const directCapMatch = await remoteClient.captureOrder(sessMatch, randomUUID(), call);
  assert.ok(directCapMatch.ok);
  const capMatch = directCapMatch.value.purchase_units[0].payments!.captures![0];

  const matchKey = `paypal_confirm_${chkMatch.id}`;
  const matchDigest = paypalOperationDigest(f.route, "confirm", matchKey, { sessionId: sessMatch });
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.orgId,
    id: paypalRequestSnapshotId(matchDigest),
    money: { operation: "confirm", sessionId: sessMatch },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: startedAt,
  }).onConflictDoNothing();
  await f.adminDb.insert(providerOperations).values({
    orgId: f.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    operationKey: matchKey,
    operation: "confirm",
    requestDigest: matchDigest,
    state: "sent",
    attemptFence: 1,
    leaseUntil: new Date(f.now() + 30_000),
    createdAt: startedAt,
    updatedAt: startedAt,
  });

  await f.deliverWebhook("PAYMENT.CAPTURE.COMPLETED", { ...capMatch, payee: { merchant_id: f.merchantRef } }, randomUUID(), { omitDefaultPayer: true });
  assert.equal((await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chkMatch.id)))).length, 0);
  const [matchOpHook] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, matchKey)));
  assert.equal(matchOpHook.state, "unknown");
  assert.equal(matchOpHook.lastErrorCode, PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING);

  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(Math.max(f.now(), Date.now()) + 1_000));
  const matchOrders = await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chkMatch.id)));
  assert.equal(matchOrders.length, 1);
  assert.equal(matchOrders[0].financialStatus, "paid");
  const [matchOpDone] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, matchKey)));
  assert.equal(matchOpDone.state, "confirmed");
  assert.equal(matchOpDone.lastErrorCode, null);
  assert.equal(matchOpDone.nextDueAt, null);
});

test("PG18: P0-1 PayPal refund parent-capture validation rejects unrelated up-link refunds, parentless refunds, and conflicting parent references", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p01_refund_parent");
  const orderA = await f.placeOrder(2500n);
  const orderB = await f.placeOrder(2500n);

  const refundBRes = await f.getGateway().refund({
    key: "pp-ref-b-" + randomUUID(),
    paymentId: orderB.captureId,
    amount: { currency: "CAD", minor: 1000n },
  }, call);
  assert.ok(refundBRes.ok);
  const refBId = refundBRes.value.id;

  assert.deepEqual(
    extractPayPalParentCaptureId({
      supplementary_data: { related_ids: { capture_id: orderA.captureId } },
      links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${orderB.captureId}` }],
    }),
    { kind: "conflict", captureIds: [orderA.captureId, orderB.captureId] },
  );
  assert.deepEqual(
    verifyPayPalRefundParentCapture(
      { links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/checkout/orders/ORD1?ref=/captures/${orderA.captureId}` }] },
      orderA.captureId,
    ),
    { ok: false, reason: "missing" },
  );
  assert.throws(
    () => normalizePayPalEvent({
      id: "evt_conflict",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: {
        id: refBId,
        amount: { currency_code: "CAD", value: "10.00" },
        supplementary_data: { related_ids: { capture_id: orderA.captureId } },
        links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${orderB.captureId}` }],
      },
    }),
    /Conflicting PayPal parent capture reference/,
  );

  type RefundViewMode = "up_link_only_b" | "no_parent" | "conflict_a_and_b" | "agree_b";
  let mode: RefundViewMode = "up_link_only_b";
  const shapedFetch: typeof fetch = async (input, init) => {
    const res = await f.fake.fetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (res.ok && new URL(url).pathname === `/v2/payments/refunds/${refBId}`) {
      const body = await res.json() as Record<string, unknown>;
      if (mode === "up_link_only_b") {
        delete body.supplementary_data;
        body.links = [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${orderB.captureId}` }];
      } else if (mode === "no_parent") {
        delete body.supplementary_data;
        delete body.links;
      } else if (mode === "conflict_a_and_b") {
        body.supplementary_data = { related_ids: { capture_id: orderA.captureId } };
        body.links = [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${orderB.captureId}` }];
      } else if (mode === "agree_b") {
        body.supplementary_data = { related_ids: { capture_id: orderB.captureId } };
        body.links = [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${orderB.captureId}` }];
      }
      return Response.json(body, { status: res.status });
    }
    return res;
  };
  const shapedGateway = createPayPalGateway(
    f.route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", merchantId: f.merchantRef, fetch: shapedFetch, now: f.now }),
    { db: f.appDb, now: f.now },
  );
  f.setActiveGateway(shapedGateway);

  const opKeyA = "pp-unbound-cap-a-" + randomUUID();
  const reqA = { paymentId: orderA.captureId, amount: { currency: "CAD", minor: "1000" } };
  const digestA = paypalOperationDigest(f.route, "refund", opKeyA, reqA);
  const at = new Date(f.now());
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.orgId,
    id: paypalRequestSnapshotId(digestA),
    money: { operation: "refund", ...reqA },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: at,
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    operationKey: opKeyA,
    operation: "refund",
    requestDigest: digestA,
    state: "unknown",
    lastErrorCode: PAYPAL_AMBIGUOUS_REFUND_ERROR,
    createdAt: at,
    updatedAt: at,
  });
  const opIdA = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    operationKey: opKeyA,
  });

  for (const rejectMode of ["up_link_only_b", "no_parent", "conflict_a_and_b"] as const) {
    mode = rejectMode;
    const retrieved = await shapedGateway.retrieveRefund(refBId, orderA.captureId, { currency: "CAD", minor: 1000n }, call);
    assert.deepEqual(retrieved, { ok: false, error: { kind: "provider", code: "conflict", unknown: true } }, rejectMode);

    const bound = await resolveAmbiguousPayPalRefund(shapedGateway, {
      operationKey: opKeyA,
      refundId: refBId,
      actor: "ops@merchant.test",
      reason: `Attempt cross-capture bind (${rejectMode})`,
    }, call);
    assert.deepEqual(bound, { ok: false, error: { kind: "provider", code: "conflict", unknown: true } }, rejectMode);

    const httpBind = await f.app.request(`/admin/v1/orgs/${f.orgId}/payments/reconciliation/${opIdA}/resolve`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${f.ownerKey}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify({
        resolution: "bind_candidate",
        providerReferenceId: refBId,
        reason: `Reconciliation API bind check (${rejectMode})`,
      }),
    });
    assert.equal(httpBind.status, 409, `${rejectMode} must be rejected by reconciliation API`);
  }

  const [opAAfterRejects] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, opKeyA)));
  assert.equal(opAAfterRejects.state, "unknown");
  assert.equal(opAAfterRejects.remoteId, null);

  mode = "up_link_only_b";
  const validUpLink = await shapedGateway.retrieveRefund(refBId, orderB.captureId, { currency: "CAD", minor: 1000n }, call);
  assert.ok(validUpLink.ok && validUpLink.value);
  assert.equal(validUpLink.value.id, refBId);
  assert.equal(validUpLink.value.paymentId, orderB.captureId);

  mode = "agree_b";
  const validBoth = await shapedGateway.retrieveRefund(refBId, orderB.captureId, { currency: "CAD", minor: 1000n }, call);
  assert.ok(validBoth.ok && validBoth.value);
  assert.equal(validBoth.value.paymentId, orderB.captureId);

  const remoteLookupKey = "pp-remote-no-parent-" + randomUUID();
  const remoteReq = { paymentId: orderA.captureId, amount: { currency: "CAD", minor: "1000" } };
  const remoteDigest = paypalOperationDigest(f.route, "refund", remoteLookupKey, remoteReq);
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.orgId,
    id: paypalRequestSnapshotId(remoteDigest),
    money: { operation: "refund", ...remoteReq },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: at,
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    operationKey: remoteLookupKey,
    operation: "refund",
    requestDigest: remoteDigest,
    state: "unknown",
    remoteId: refBId,
    createdAt: at,
    updatedAt: at,
  });
  mode = "no_parent";
  const remoteFound = await shapedGateway.findOperation(remoteLookupKey, call);
  assert.deepEqual(remoteFound, { ok: false, error: { kind: "provider", code: "conflict", unknown: true } });

  const orderLookupKey = "pp-order-search-mismatch-" + randomUUID();
  const orderCustomId = paypalRefundAttemptCustomId(orderLookupKey, 1);
  const orderReq = { paymentId: orderA.captureId, amount: { currency: "CAD", minor: "1000" } };
  const orderDigest = paypalOperationDigest(f.route, "refund", orderLookupKey, orderReq);
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.orgId,
    id: paypalRequestSnapshotId(orderDigest),
    money: { operation: "refund", ...orderReq, customId: orderCustomId },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: at,
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    operationKey: orderLookupKey,
    operation: "refund",
    requestDigest: orderDigest,
    state: "unknown",
    createdAt: at,
    updatedAt: at,
  });
  const capAOrderId = f.fake.captures.get(orderA.captureId)!.supplementary_data.related_ids.order_id;
  const orderSearchFetch: typeof fetch = async (input, init) => {
    const res = await f.fake.fetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (res.ok && new URL(url).pathname === `/v2/checkout/orders/${capAOrderId}`) {
      const body = await res.json() as { purchase_units: { payments?: { refunds?: Record<string, unknown>[] } }[] };
      body.purchase_units[0].payments ??= {};
      body.purchase_units[0].payments.refunds = [
        {
          id: "R_WRONG_UP",
          status: "COMPLETED",
          amount: { currency_code: "CAD", value: "10.00" },
          custom_id: orderCustomId,
          create_time: at.toISOString(),
          links: [{ rel: "up", href: `https://api-m.sandbox.paypal.com/v2/payments/captures/${orderB.captureId}` }],
        },
        {
          id: "R_NO_PARENT",
          status: "COMPLETED",
          amount: { currency_code: "CAD", value: "10.00" },
          custom_id: orderCustomId,
          create_time: at.toISOString(),
        },
      ];
      return Response.json(body, { status: res.status });
    }
    return res;
  };
  const orderSearchGateway = createPayPalGateway(
    f.route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", merchantId: f.merchantRef, fetch: orderSearchFetch, now: f.now }),
    { db: f.appDb, now: f.now },
  );
  const orderSearchFound = await orderSearchGateway.findOperation(orderLookupKey, call);
  assert.deepEqual(orderSearchFound, { ok: true, value: null });
  const [orderSearchOp] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, orderLookupKey)));
  assert.equal(orderSearchOp.state, "unknown");
  assert.equal(orderSearchOp.remoteId, null);
});

test("PG18: P0-4 crash after PayPal confirm commits before applyGatewayCheckout recovers via replay worker without shopper retry or webhook", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p04_crash_recovery");
  const checkoutApp = testApp(f.adminDb, f.deps);
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  const [levelBefore] = await f.adminDb.select().from(inventoryLevels)
    .where(and(eq(inventoryLevels.orgId, f.orgId), eq(inventoryLevels.variantId, f.shop.B.id)));

  const cart1 = await newCart(f.shop, [{ variant: f.shop.B, quantity: 2 }], [], "crash1@example.org", addr);
  const html1 = await (await checkoutApp.request(`/checkouts/cn/${cart1.token}?key=${cart1.key}`)).text();
  const sess1 = /data-session-id="([^"]+)"/.exec(html1)![1];
  const [chk1] = await f.adminDb.select().from(checkouts)
    .where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sess1)));
  assert.equal(chk1.status, "open");
  f.fake.approve(sess1);

  const confirmKey1 = `paypal_confirm_${chk1.id}`;
  const confirmed1 = await f.freshGateway().confirm({ key: confirmKey1, sessionId: sess1, token: sess1 }, call);
  assert.ok(confirmed1.ok && confirmed1.value.paymentId && confirmed1.value.state === "paid");
  const cap1Id = confirmed1.value.paymentId;

  const [opCrashed1] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, confirmKey1)));
  assert.equal(opCrashed1.state, "confirmed");
  assert.equal(opCrashed1.remoteId, cap1Id);
  assert.ok(opCrashed1.nextDueAt, "next_due_at must stay armed until local checkout settlement commits");
  assert.equal((await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk1.id)))).length, 0);
  const [resBefore1] = await f.adminDb.select().from(inventoryReservations)
    .where(and(eq(inventoryReservations.orgId, f.orgId), eq(inventoryReservations.checkoutId, chk1.id)));
  assert.equal(resBefore1.status, "active");

  await drainProviderEvents(f.appDb, {
    scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]),
  }, f.orgId);

  const orders1 = await f.adminDb.select().from(orders)
    .where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk1.id)));
  assert.equal(orders1.length, 1);
  assert.equal(orders1[0].financialStatus, "paid");
  assert.equal(orders1[0].providerPaymentId, cap1Id);
  assert.equal(orders1[0].providerChargeId, cap1Id);
  assert.equal(orders1[0].capturedMinor, chk1.totalMinor);

  const [chk1After] = await f.adminDb.select().from(checkouts)
    .where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.id, chk1.id)));
  assert.equal(chk1After.status, "completed");
  assert.equal(chk1After.providerPaymentId, cap1Id);

  const [resAfter1] = await f.adminDb.select().from(inventoryReservations)
    .where(and(eq(inventoryReservations.orgId, f.orgId), eq(inventoryReservations.checkoutId, chk1.id)));
  assert.equal(resAfter1.status, "consumed");
  const [levelAfter1] = await f.adminDb.select().from(inventoryLevels)
    .where(and(eq(inventoryLevels.orgId, f.orgId), eq(inventoryLevels.variantId, f.shop.B.id)));
  assert.equal(levelAfter1.committed, levelBefore.committed + 2);
  assert.equal(levelAfter1.reserved, levelBefore.reserved);

  const sales1 = await f.adminDb.select().from(paymentTransactions)
    .where(and(eq(paymentTransactions.orgId, f.orgId), eq(paymentTransactions.orderId, orders1[0].id)));
  assert.equal(sales1.length, 1);
  assert.equal(sales1[0].kind, "sale");
  assert.equal(sales1[0].status, "succeeded");
  assert.equal(sales1[0].providerPaymentId, cap1Id);

  const outbox1 = await f.adminDb.select().from(outbox).where(eq(outbox.orgId, f.orgId));
  const topics1 = outbox1
    .filter(e => (e.payload as { order_number?: number } | null)?.order_number === orders1[0].number)
    .map(e => e.topic);
  assert.ok(topics1.includes("orders/create"));
  assert.ok(topics1.includes("orders/paid"));

  const [opSettled1] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, confirmKey1)));
  assert.equal(opSettled1.state, "confirmed");
  assert.equal(opSettled1.nextDueAt, null);

  await drainProviderEvents(f.appDb, {
    scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]),
  }, f.orgId);
  const cap1Resource = f.fake.captures.get(cap1Id)!;
  await f.deliverWebhook("PAYMENT.CAPTURE.COMPLETED", { ...cap1Resource, payee: { merchant_id: f.merchantRef } }, randomUUID(), { omitDefaultPayer: true });
  assert.equal((await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk1.id)))).length, 1);
  assert.equal((await f.adminDb.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, f.orgId), eq(paymentTransactions.orderId, orders1[0].id)))).length, 1);

  const cart2 = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], "crash2@example.org", addr);
  const html2 = await (await checkoutApp.request(`/checkouts/cn/${cart2.token}?key=${cart2.key}`)).text();
  const sess2 = /data-session-id="([^"]+)"/.exec(html2)![1];
  const [chk2] = await f.adminDb.select().from(checkouts)
    .where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sess2)));
  f.fake.approve(sess2);
  const confirmKey2 = `paypal_confirm_${chk2.id}`;
  const confirmed2 = await f.freshGateway().confirm({ key: confirmKey2, sessionId: sess2, token: sess2 }, call);
  assert.ok(confirmed2.ok && confirmed2.value.paymentId);
  await f.adminDb.update(providerOperations).set({ nextDueAt: null })
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, confirmKey2)));

  await drainProviderEvents(f.appDb, {
    scheduledRegistry: async () => new Map([[f.childId, f.freshGateway()]]),
  }, f.orgId);
  const orders2 = await f.adminDb.select().from(orders)
    .where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chk2.id)));
  assert.equal(orders2.length, 1);
  assert.equal(orders2[0].financialStatus, "paid");
  const [chk2After] = await f.adminDb.select().from(checkouts)
    .where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.id, chk2.id)));
  assert.equal(chk2After.status, "completed");
});

test("PG18: P1-1 failed PayPal refunds record refused with clean retry attempt progression and retrieval errors preserve reversal uncertainty", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p11_failed_reversal");
  const order1 = await f.placeOrder(2500n);
  const reversalKey = `recon_refund_pp_p11_${randomUUID()}`;

  f.fake.nextRefundStatus = "FAILED";
  const attempt1 = await f.freshGateway().refund({
    key: reversalKey,
    paymentId: order1.captureId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.ok(attempt1.ok);
  assert.equal(attempt1.value.status, "failed");

  const [opAfter1] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, reversalKey)));
  assert.equal(opAfter1.state, "refused");
  assert.equal(opAfter1.lastErrorCode, PAYPAL_REFUND_FAILED_ERROR);
  assert.equal(opAfter1.remoteId, attempt1.value.id);
  assert.equal(opAfter1.nextDueAt, null);

  const foundAfter1 = await f.freshGateway().findOperation(reversalKey, call);
  assert.ok(foundAfter1.ok && foundAfter1.value && "status" in foundAfter1.value);
  assert.equal(foundAfter1.value.id, attempt1.value.id);
  assert.equal(foundAfter1.value.status, "failed");

  f.fake.nextRefundStatus = "CANCELLED";
  const attempt2 = await f.freshGateway().refund({
    key: reversalKey,
    paymentId: order1.captureId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.ok(attempt2.ok);
  assert.equal(attempt2.value.status, "failed");
  assert.notEqual(attempt2.value.id, attempt1.value.id);
  const attempt2Req = f.fake.requests.filter(r => r.method === "POST" && /\/refund$/.test(new URL(r.url).pathname)).at(-1)!;
  assert.equal(attempt2Req.headers.get("paypal-request-id"), paypalRefundAttemptWireKey(reversalKey, 2));

  f.fake.fault("timeout", /\/refund$/);
  const attempt3TimedOut = await f.freshGateway().refund({
    key: reversalKey,
    paymentId: order1.captureId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.equal(attempt3TimedOut.ok, false);
  const [opUncertain3] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, reversalKey)));
  assert.equal(opUncertain3.state, "unknown");

  const refundsBeforeRetry3 = f.fake.refunds.size;
  const attempt3Retry = await f.freshGateway().refund({
    key: reversalKey,
    paymentId: order1.captureId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.ok(attempt3Retry.ok);
  assert.equal(attempt3Retry.value.status, "succeeded");
  assert.equal(f.fake.refunds.size, refundsBeforeRetry3, "uncertain retry must reuse attempt 3 wire key without creating a duplicate refund");
  const attempt3Reqs = f.fake.requests.filter(r => r.method === "POST" && /\/refund$/.test(new URL(r.url).pathname)).slice(-2);
  assert.equal(attempt3Reqs[0].headers.get("paypal-request-id"), paypalRefundAttemptWireKey(reversalKey, 3));
  assert.equal(attempt3Reqs[1].headers.get("paypal-request-id"), paypalRefundAttemptWireKey(reversalKey, 3));

  const [opConfirmed3] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, reversalKey)));
  assert.equal(opConfirmed3.state, "confirmed");
  assert.equal(opConfirmed3.remoteId, attempt3Retry.value.id);
  assert.equal(opConfirmed3.lastErrorCode, null);

  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };
  const tamperedShipping = {
    address: { address_line_1: "999 Changed Rd", admin_area_2: "Montreal", admin_area_1: "QC", postal_code: "H3A 1A1", country_code: "CA" },
  };
  let mutator: ((url: string, body: { purchase_units: { shipping?: object }[] }) => void) | undefined;
  let refundGetOverride: ((refundId: string) => Response | null) | undefined;
  const customFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(url).pathname;
    if (refundGetOverride && (!init?.method || init.method === "GET") && pathname.startsWith("/v2/payments/refunds/")) {
      const overridden = refundGetOverride(pathname.slice("/v2/payments/refunds/".length));
      if (overridden) return overridden;
    }
    if (refundGetOverride && (!init?.method || init.method === "GET") && pathname.startsWith("/v2/payments/captures/")) {
      const res = await f.fake.fetch(input, init);
      if (res.ok) {
        const body = await res.json() as Record<string, unknown>;
        delete body.supplementary_data;
        return Response.json(body, { status: res.status });
      }
      return res;
    }
    const res = await f.fake.fetch(input, init);
    if (mutator && pathname.endsWith("/capture") && res.ok) {
      const body = await res.json() as { purchase_units: { shipping?: object }[] };
      mutator(url, body);
      return Response.json(body, { status: res.status });
    }
    return res;
  };
  const makeCustomGateway = () => createPayPalGateway(
    f.route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", merchantId: f.merchantRef, fetch: customFetch, now: f.now }),
    { db: f.appDb, now: f.now },
  );
  f.setActiveGateway(makeCustomGateway());
  const checkoutApp = testApp(f.adminDb, {
    ...f.deps,
    registry: () => new Map([[f.childId, makeCustomGateway()]]),
  });

  async function createMismatchCheckout(email: string) {
    const cart = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], email, addr);
    const html = await (await checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sess = /data-session-id="([^"]+)"/.exec(html)![1];
    const rev = /data-revision="([^"]+)"/.exec(html)![1];
    f.fake.approve(sess);
    mutator = (_url, body) => {
      f.fake.orders.get(sess)!.purchase_units[0].shipping = tamperedShipping;
      body.purchase_units[0].shipping = tamperedShipping;
    };
    const res = await checkoutApp.request(`/checkouts/cn/${cart.token}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
      body: JSON.stringify({ key: cart.key, sessionId: sess, revision: rev, orderID: sess, email }),
    });
    mutator = undefined;
    assert.equal(res.status, 200);
    await pollPayPalOperations(f.appDb, makeCustomGateway(), new Date(f.now() + 1_000));
    const [chk] = await f.adminDb.select().from(checkouts)
      .where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sess)));
    const opKey = `paypal_confirm_${chk.id}`;
    const opId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.route.accountId,
      merchantAccountId: f.route.merchantAccountId,
      operationKey: opKey,
    });
    return { chk, opKey, opId };
  }

  const syncRetryCase = await createMismatchCheckout("sync-retry@example.org");
  f.fake.nextRefundStatus = "FAILED";
  const revFailRes = await f.app.request(`/admin/v1/orgs/${f.orgId}/payments/reconciliation/${syncRetryCase.opId}/resolve`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${f.ownerKey}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify({ resolution: "refund_or_void", reason: "First reversal attempt fails at PayPal" }),
  });
  assert.equal(revFailRes.status, 409);

  const revRetryRes = await f.app.request(`/admin/v1/orgs/${f.orgId}/payments/reconciliation/${syncRetryCase.opId}/resolve`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${f.ownerKey}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Second reversal attempt succeeds cleanly" }),
  });
  assert.equal(revRetryRes.status, 200, await revRetryRes.clone().text());
  const revRetryJson = await revRetryRes.json() as { state: string };
  assert.equal(revRetryJson.state, "refused");
  const [syncChkAfter] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, syncRetryCase.chk.id));
  assert.equal(syncChkAfter.status, "expired");

  const uncertainCase = await createMismatchCheckout("uncertain-poll@example.org");
  f.fake.nextRefundStatus = "PENDING";
  const pendingRes = await f.app.request(`/admin/v1/orgs/${f.orgId}/payments/reconciliation/${uncertainCase.opId}/resolve`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${f.ownerKey}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Pending reversal with retrieval errors" }),
  });
  assert.equal(pendingRes.status, 200);
  const pendingBody = await pendingRes.json() as { state: string; providerReferenceId: string };
  assert.equal(pendingBody.state, "reconciling");
  const pendingRefId = pendingBody.providerReferenceId;

  const errorScenarios: [string, () => Response][] = [
    ["404_missing", () => Response.json({ name: "RESOURCE_NOT_FOUND", details: [{ issue: "RESOURCE_NOT_FOUND" }] }, { status: 404 })],
    ["401_config", () => Response.json({ name: "INVALID_TOKEN" }, { status: 401 })],
    ["400_invalid", () => Response.json({ name: "INVALID_REQUEST" }, { status: 400 })],
    ["200_malformed", () => new Response("{", { status: 200 })],
    ["200_no_parent", () => Response.json({ id: pendingRefId, status: "COMPLETED", amount: f.fake.refunds.get(pendingRefId)!.amount }, { status: 200 })],
  ];
  for (const [label, responder] of errorScenarios) {
    refundGetOverride = () => responder();
    f.advanceClock(6 * 60_000);
    await pollPayPalOperations(f.appDb, makeCustomGateway(), new Date(f.now()));
    const [confirmOp] = await f.adminDb.select().from(providerOperations)
      .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, uncertainCase.opKey)));
    assert.equal(confirmOp.state, "unknown", `${label} must keep confirm op unknown`);
    assert.equal(confirmOp.lastErrorCode, RECONCILED_REFUND_PENDING_ERROR, `${label} must NOT convert retrieval error into terminal failure`);
    assert.ok(confirmOp.nextDueAt && confirmOp.nextDueAt.getTime() > f.now(), `${label} must keep retry scheduled`);
    const [chkStillOpen] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, uncertainCase.chk.id));
    assert.equal(chkStillOpen.status, "open", `${label} must NOT release checkout prematurely`);
  }

  refundGetOverride = undefined;
  f.fake.setRefundStatus(pendingRefId, "COMPLETED");
  f.advanceClock(6 * 60_000);
  await pollPayPalOperations(f.appDb, makeCustomGateway(), new Date(f.now()));
  const [confirmDone] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, uncertainCase.opKey)));
  assert.equal(confirmDone.state, "refused");
  assert.equal(confirmDone.lastErrorCode, "reconciled_refunded");
  assert.equal(confirmDone.nextDueAt, null);
  const [reversalDone] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, `recon_refund_${uncertainCase.opKey}`)));
  assert.equal(reversalDone.state, "confirmed");
  assert.equal(reversalDone.lastErrorCode, null);
  assert.equal(reversalDone.nextDueAt, null);
  const [chkReleased] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, uncertainCase.chk.id));
  assert.equal(chkReleased.status, "expired");
});

test("PG18: PayPal poller preserves late_credit_after_failed_refund, async reversal sorts child attempts numerically, and parks checkout_release_failed without leaking holds", async (t) => {
  const f = await paypalRefundFixture(t, "pp_audit_late_and_async_release");

  // 1. Polled late credit after failed refund MUST preserve lastErrorCode = late_credit_after_failed_refund.
  const order1 = await f.placeOrder(2500n);
  f.fake.nextRefundStatus = "PENDING";
  const pendingRes = await f.postRefund(order1.orderId, { amountMinor: 1000, reason: "Late credit poll test" });
  assert.equal(pendingRes.status, 201);
  const refund1Id = pendingRes.json.refund.id;
  const [op1] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.remoteId, refund1Id)));
  // Simulate refund row marked failed earlier while provider_operations is still due for polling and PayPal later settles COMPLETED.
  await f.adminDb.update(refunds).set({ status: "failed" })
    .where(and(eq(refunds.orgId, f.orgId), eq(refunds.providerRefundId, refund1Id)));
  f.fake.setRefundStatus(refund1Id, "COMPLETED");
  await f.adminDb.update(providerOperations).set({ nextDueAt: new Date(f.now() - 1_000) })
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, op1.operationKey)));

  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 1_000));
  const [op1AfterLate] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, op1.operationKey)));
  assert.equal(op1AfterLate.state, "unknown");
  assert.equal(op1AfterLate.lastErrorCode, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR, "poller must NOT clobber late_credit_after_failed_refund back to null");
  assert.equal(op1AfterLate.nextDueAt, null);
  const [ord1AfterLate] = await f.adminDb.select().from(orders).where(eq(orders.id, order1.orderId));
  assert.equal(ord1AfterLate.refundedMinor, 0n);
  assert.match(ord1AfterLate.attentionReason ?? "", /late_credit_after_failed_refund/);

  // Subsequent poll leaves the parked late-credit finding untouched.
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 10 * 60_000));
  const [op1AfterSecondPoll] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, op1.operationKey)));
  assert.equal(op1AfterSecondPoll.lastErrorCode, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR);
  assert.equal(op1AfterSecondPoll.nextDueAt, null);

  // 2. Async reversal completion sorts child attempts numerically (ignoring newer updatedAt on attempt 1 or bogus suffix)
  //    and checks releaseCheckout return value: parks checkout_release_failed while open+blocked, then releases cleanly once unblocked.
  const checkoutApp = testApp(f.adminDb, f.deps);
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };
  const cart = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], "pp-async-rel@example.org", addr);
  const html = await (await checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
  const sessId = /data-session-id="([^"]+)"/.exec(html)![1];
  const [chk] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sessId)));
  await f.adminDb.update(checkouts).set({ version: 2, providerPaymentId: null }).where(eq(checkouts.id, chk.id));
  f.fake.approve(sessId);
  const confirmKey = `paypal_confirm_${chk.id}`;
  const confirmed = await f.freshGateway().confirm({ key: confirmKey, sessionId: sessId, token: sessId }, call);
  assert.ok(confirmed.ok && confirmed.value.paymentId);
  const opId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    operationKey: confirmKey,
  });

  // Attempt 1 fails synchronously; Attempt 2 starts PENDING.
  f.fake.nextRefundStatus = "FAILED";
  const fail1 = await f.app.request(`/admin/v1/orgs/${f.orgId}/payments/reconciliation/${opId}/resolve`, {
    method: "POST",
    headers: { authorization: `Bearer ${f.ownerKey}`, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Attempt 1 fails" }),
  });
  assert.equal(fail1.status, 409);

  f.fake.nextRefundStatus = "PENDING";
  const pend2 = await f.app.request(`/admin/v1/orgs/${f.orgId}/payments/reconciliation/${opId}/resolve`, {
    method: "POST",
    headers: { authorization: `Bearer ${f.ownerKey}`, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Attempt 2 pending" }),
  });
  assert.equal(pend2.status, 200);
  const pend2Body = await pend2.json() as { providerReferenceId: string; state: string };
  assert.equal(pend2Body.state, "reconciling");

  // Bump attempt 1's updatedAt AFTER attempt 2 AND insert a non-attempt sibling `recon_refund_<key>_bogus` with even newer updatedAt!
  const futureA = new Date(f.now() + 30_000);
  const futureB = new Date(f.now() + 60_000);
  await f.adminDb.update(providerOperations).set({ updatedAt: futureA })
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, `recon_refund_${confirmKey}`)));
  await f.adminDb.insert(providerOperations).values({
    orgId: f.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    operationKey: `recon_refund_${confirmKey}_bogus`,
    operation: "refund",
    requestDigest: paypalOperationDigest(f.route, "refund", `recon_refund_${confirmKey}_bogus`, {}),
    state: "unknown",
    createdAt: futureB,
    updatedAt: futureB,
  });

  // Block releaseCheckout with a live agentPaymentAttempts row, then complete attempt 2 at PayPal.
  await f.adminDb.insert(agentPaymentAttempts).values({
    orgId: f.orgId,
    id: randomUUID(),
    checkoutId: chk.id,
    providerKey: `block-async-${chk.id}`,
    paymentProvider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    status: "pending",
    amountMinor: chk.totalMinor!,
    currency: "CAD",
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  f.fake.setRefundStatus(pend2Body.providerReferenceId, "COMPLETED");
  f.advanceClock(6 * 60_000);
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now()));

  // Must have selected attempt 2 (NOT attempt 1 / bogus), detected releaseCheckout() === false, and parked under checkout_release_failed!
  const [confirmBlocked] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, confirmKey)));
  assert.equal(confirmBlocked.state, "unknown");
  assert.equal(confirmBlocked.lastErrorCode, CHECKOUT_RELEASE_FAILED_ERROR);
  assert.ok(confirmBlocked.nextDueAt !== null);
  assert.equal((await f.adminDb.select().from(checkouts).where(eq(checkouts.id, chk.id)))[0].status, "open");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.checkoutId, chk.id))).length, 0);

  // Unblock agent attempt -> next poll releases checkout and marks refused/reconciled_refunded with 0 orders created!
  await f.adminDb.update(agentPaymentAttempts).set({ status: "declined" })
    .where(and(eq(agentPaymentAttempts.orgId, f.orgId), eq(agentPaymentAttempts.checkoutId, chk.id)));
  f.advanceClock(6 * 60_000);
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now()));
  const [confirmDone] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, confirmKey)));
  assert.equal(confirmDone.state, "refused");
  assert.equal(confirmDone.lastErrorCode, "reconciled_refunded");
  assert.equal(confirmDone.nextDueAt, null);
  assert.equal((await f.adminDb.select().from(checkouts).where(eq(checkouts.id, chk.id)))[0].status, "expired");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.checkoutId, chk.id))).length, 0);
});

test("PG18: P1-1 PayPal beta.10 legacy 8-hex reversal keys parse deterministically, recover pending->succeeded without duplicate writes, and quarantine ambiguous histories", async (t) => {
  // Pure unit checks for shared reversal key parser and history analyzer.
  assert.deepEqual(parseReversalAttemptKey("recon_refund", "op_1", "recon_refund_op_1"), { kind: "base", attempt: 1 });
  assert.deepEqual(parseReversalAttemptKey("recon_refund", "op_1", "recon_refund_op_1_a2"), { kind: "numbered", attempt: 2 });
  assert.deepEqual(parseReversalAttemptKey("recon_refund", "op_1", "recon_refund_op_1_019c1234"), { kind: "legacy", suffix: "019c1234" });
  assert.deepEqual(parseReversalAttemptKey("recon_void", "op_1", "recon_void_op_1_deadbeef"), { kind: "legacy", suffix: "deadbeef" });
  assert.equal(parseReversalAttemptKey("recon_refund", "op_1", "recon_refund_op_1_bogus"), null);

  const t0 = new Date("2026-06-01T00:00:00.000Z");
  const t1 = new Date("2026-06-01T00:01:00.000Z");
  const t2 = new Date("2026-06-01T00:02:00.000Z");
  const cleanLegacy = analyzeReversalHistory("recon_refund", "P", [
    { operationKey: "recon_refund_P", state: "refused", createdAt: t0 },
    { operationKey: "recon_refund_P_019c1234", state: "confirmed", createdAt: t1 },
  ]);
  assert.equal(cleanLegacy.kind, "latest");
  if (cleanLegacy.kind === "latest") {
    assert.equal(cleanLegacy.row.operationKey, "recon_refund_P_019c1234");
    assert.equal(cleanLegacy.nextAttempt, 3);
  }
  const ambDualLegacy = analyzeReversalHistory("recon_refund", "P", [
    { operationKey: "recon_refund_P", state: "refused", createdAt: t0 },
    { operationKey: "recon_refund_P_019c1111", state: "unknown", createdAt: t1 },
    { operationKey: "recon_refund_P_019c2222", state: "unknown", createdAt: t2 },
  ]);
  assert.equal(ambDualLegacy.kind, "ambiguous");
  const ambTieLegacy = analyzeReversalHistory("recon_refund", "P", [
    { operationKey: "recon_refund_P", state: "refused", createdAt: t0 },
    { operationKey: "recon_refund_P_019c1111", state: "refused", createdAt: t1 },
    { operationKey: "recon_refund_P_019c2222", state: "unknown", createdAt: t1 },
  ]);
  assert.equal(ambTieLegacy.kind, "ambiguous");

  // PG18 PayPal poller test: legacy pending -> completed releases checkout with 0 duplicate writes; ambiguous dual legacy quarantines.
  const f = await paypalRefundFixture(t, "pp_p11_legacy_poller");
  const checkoutApp = testApp(f.adminDb, f.deps);
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  async function seedConfirmedCheckout(email: string) {
    const cart = await newCart(f.shop, [{ variant: f.shop.B, quantity: 1 }], [], email, addr);
    const html = await (await checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sess = /data-session-id="([^"]+)"/.exec(html)![1];
    const [chk] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.orgId), eq(checkouts.providerSessionId, sess)));
    f.fake.approve(sess);
    const confirmKey = `paypal_confirm_${chk.id}`;
    const confirmed = await f.freshGateway().confirm({ key: confirmKey, sessionId: sess, token: sess }, call);
    assert.ok(confirmed.ok && confirmed.value.paymentId);
    return { chk, confirmKey, captureId: confirmed.value.paymentId };
  }

  // Case 1: failed base + pending beta.10 legacy 8-hex retry -> stays pending, then completes cleanly on poll!
  const c1 = await seedConfirmedCheckout("pp-legacy-ok@example.org");
  f.fake.nextRefundStatus = "PENDING";
  const legacyKey1 = `recon_refund_${c1.confirmKey}_019c1234`;
  const legacyRefund1 = await f.freshGateway().refund({
    key: legacyKey1,
    paymentId: c1.captureId,
    amount: { currency: "CAD", minor: c1.chk.totalMinor! },
  }, call);
  assert.ok(legacyRefund1.ok && legacyRefund1.value.status === "pending");
  const baseCreated = new Date(f.now() - 10_000);
  await f.adminDb.insert(providerOperations).values({
    orgId: f.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.route.accountId,
    merchantAccountId: f.route.merchantAccountId,
    operationKey: `recon_refund_${c1.confirmKey}`,
    operation: "refund",
    requestDigest: paypalOperationDigest(f.route, "refund", `recon_refund_${c1.confirmKey}`, { paymentId: c1.captureId }),
    state: "refused",
    lastErrorCode: PAYPAL_REFUND_FAILED_ERROR,
    createdAt: baseCreated,
    updatedAt: baseCreated,
  });
  await f.adminDb.update(providerOperations).set({
    state: "unknown",
    lastErrorCode: RECONCILED_REFUND_PENDING_ERROR,
    nextDueAt: new Date(f.now()),
  }).where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, c1.confirmKey)));

  const refundsBeforePoll = f.fake.refunds.size;
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 1_000));
  const [c1StillPending] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, c1.confirmKey)));
  assert.equal(c1StillPending.state, "unknown");
  assert.equal(c1StillPending.lastErrorCode, RECONCILED_REFUND_PENDING_ERROR);
  assert.equal(f.fake.refunds.size, refundsBeforePoll, "pending beta.10 legacy poll must issue 0 duplicate refunds");

  f.fake.setRefundStatus(legacyRefund1.value.id, "COMPLETED");
  f.advanceClock(6 * 60_000);
  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now()));
  const [c1Done] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, c1.confirmKey)));
  assert.equal(c1Done.state, "refused");
  assert.equal(c1Done.lastErrorCode, "reconciled_refunded");
  assert.equal(c1Done.nextDueAt, null);
  assert.equal((await f.adminDb.select().from(checkouts).where(eq(checkouts.id, c1.chk.id)))[0].status, "expired");
  assert.equal(f.fake.refunds.size, refundsBeforePoll);

  // Case 2: failed base + two non-refused beta.10 legacy 8-hex retries -> quarantined into ambiguous_refund_manual_review!
  const c2 = await seedConfirmedCheckout("pp-legacy-amb@example.org");
  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.route.accountId,
      merchantAccountId: f.route.merchantAccountId,
      operationKey: `recon_refund_${c2.confirmKey}`,
      operation: "refund",
      requestDigest: paypalOperationDigest(f.route, "refund", `recon_refund_${c2.confirmKey}`, { paymentId: c2.captureId }),
      state: "refused",
      lastErrorCode: PAYPAL_REFUND_FAILED_ERROR,
      createdAt: new Date(f.now() - 20_000),
      updatedAt: new Date(f.now() - 20_000),
    },
    {
      orgId: f.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.route.accountId,
      merchantAccountId: f.route.merchantAccountId,
      operationKey: `recon_refund_${c2.confirmKey}_019caaaa`,
      operation: "refund",
      requestDigest: paypalOperationDigest(f.route, "refund", `recon_refund_${c2.confirmKey}_019caaaa`, { paymentId: c2.captureId }),
      state: "unknown",
      createdAt: new Date(f.now() - 10_000),
      updatedAt: new Date(f.now() - 10_000),
    },
    {
      orgId: f.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.route.accountId,
      merchantAccountId: f.route.merchantAccountId,
      operationKey: `recon_refund_${c2.confirmKey}_019cbbbb`,
      operation: "refund",
      requestDigest: paypalOperationDigest(f.route, "refund", `recon_refund_${c2.confirmKey}_019cbbbb`, { paymentId: c2.captureId }),
      state: "unknown",
      createdAt: new Date(f.now() - 5_000),
      updatedAt: new Date(f.now() - 5_000),
    },
  ]);
  await f.adminDb.update(providerOperations).set({
    state: "unknown",
    lastErrorCode: RECONCILED_REFUND_PENDING_ERROR,
    nextDueAt: new Date(f.now()),
  }).where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, c2.confirmKey)));

  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 1_000));
  const [c2Quarantined] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, c2.confirmKey)));
  assert.equal(c2Quarantined.state, "unknown");
  assert.equal(c2Quarantined.lastErrorCode, PAYPAL_AMBIGUOUS_REFUND_ERROR);
  assert.equal(c2Quarantined.nextDueAt, null);
  assert.equal(f.fake.refunds.size, refundsBeforePoll);
});

test("PG18: P1-12 resolveAmbiguousPayPalRefund binds only current-attempt custom_id or non-prior untagged refunds and rejects historical failed attempt candidates", async (t) => {
  const f = await paypalRefundFixture(t, "pp_p12_current_attempt_bind");
  const tokRes = await f.fake.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: {
      authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const accessToken = (await tokRes.json() as { access_token: string }).access_token;
  const authAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: f.merchantRef })).toString("base64url") + ".";

  // Case 1: failed attempt 1 (RF-ATTEMPT-1, attempt-1 custom_id) -> uncertain attempt 2 -> reject RF-ATTEMPT-1 and attempt-1 tag, accept attempt-2 tag!
  const order1 = await f.placeOrder(10_000n);
  const key1 = "pp-p12-a2-" + randomUUID();
  f.fake.nextRefundStatus = "FAILED";
  const a1 = await f.freshGateway().refund({ key: key1, paymentId: order1.captureId, amount: { currency: "CAD", minor: 2500n } }, call);
  assert.ok(a1.ok && a1.value.status === "failed");
  const attempt1Id = a1.value.id;

  f.fake.fault("timeout", /\/refund$/);
  const a2 = await f.freshGateway().refund({ key: key1, paymentId: order1.captureId, amount: { currency: "CAD", minor: 2500n } }, call);
  assert.equal(a2.ok, false);

  const attempt2Ref = [...f.fake.refunds.values()].find((r) => r.custom_id === paypalRefundAttemptCustomId(key1, 2));
  assert.ok(attempt2Ref);

  // Reject failed attempt 1 refund ID (both while FAILED and if flipped COMPLETED).
  const rejectFailedA1 = await resolveAmbiguousPayPalRefund(f.freshGateway(), {
    operationKey: key1,
    refundId: attempt1Id,
    actor: "ops@merchant.test",
    reason: "Try binding failed attempt-1 refund",
  }, call);
  assert.deepEqual(rejectFailedA1, { ok: false, error: { kind: "provider", code: "conflict", unknown: false } });

  f.fake.setRefundStatus(attempt1Id, "COMPLETED");
  const rejectFlippedA1 = await resolveAmbiguousPayPalRefund(f.freshGateway(), {
    operationKey: key1,
    refundId: attempt1Id,
    actor: "ops@merchant.test",
    reason: "Try binding attempt-1 refund after status flip",
  }, call);
  assert.deepEqual(rejectFlippedA1, { ok: false, error: { kind: "provider", code: "conflict", unknown: false } });

  // Reject a distinct refund tagged with attempt-1's custom_id.
  const staleTagRes = await f.fake.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${order1.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "paypal-auth-assertion": authAssertion,
      "paypal-request-id": "pp-p12-stale-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      amount: { currency_code: "CAD", value: "25.00" },
      custom_id: paypalRefundAttemptCustomId(key1, 1),
    }),
  });
  assert.equal(staleTagRes.status, 201);
  const staleTagRefund = await staleTagRes.json() as { id: string };
  const rejectStaleA1Tag = await resolveAmbiguousPayPalRefund(f.freshGateway(), {
    operationKey: key1,
    refundId: staleTagRefund.id,
    actor: "ops@merchant.test",
    reason: "Try binding historical attempt-1 custom_id",
  }, call);
  assert.deepEqual(rejectStaleA1Tag, { ok: false, error: { kind: "provider", code: "conflict", unknown: false } });

  const [op1BeforeBind] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, key1)));
  assert.equal(op1BeforeBind.state, "unknown");
  assert.equal(op1BeforeBind.remoteId, null);

  // Accept current attempt-2 refund!
  const acceptA2 = await resolveAmbiguousPayPalRefund(f.freshGateway(), {
    operationKey: key1,
    refundId: attempt2Ref.id,
    actor: "ops@merchant.test",
    reason: "Bind verified attempt-2 refund",
  }, call);
  assert.ok(acceptA2.ok && acceptA2.value.id === attempt2Ref.id);

  // Case 2: on attempt 2, an untagged refund NOT matching any priorFailedRefundId MAY bind,
  // while an untagged refund whose ID IS recorded in priorFailedRefundIds MUST be rejected!
  const order2 = await f.placeOrder(2500n);
  const key2 = "pp-p12-untagged-" + randomUUID();
  f.fake.nextRefundStatus = "FAILED";
  const o2a1 = await f.freshGateway().refund({ key: key2, paymentId: order2.captureId, amount: { currency: "CAD", minor: 1000n } }, call);
  assert.ok(o2a1.ok && o2a1.value.status === "failed");
  // Strip custom_id from attempt-1 refund in FakePayPal to prove priorFailedRefundIds alone blocks it even if untagged!
  delete f.fake.refunds.get(o2a1.value.id)!.custom_id;

  f.fake.fault("503", /\/refund$/);
  const o2a2 = await f.freshGateway().refund({ key: key2, paymentId: order2.captureId, amount: { currency: "CAD", minor: 1000n } }, call);
  assert.equal(o2a2.ok, false);

  const rejectUntaggedPrior = await resolveAmbiguousPayPalRefund(f.freshGateway(), {
    operationKey: key2,
    refundId: o2a1.value.id,
    actor: "ops@merchant.test",
    reason: "Try binding untagged prior failed refund ID",
  }, call);
  assert.deepEqual(rejectUntaggedPrior, { ok: false, error: { kind: "provider", code: "conflict", unknown: false } });

  const extUntaggedRes = await f.fake.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${order2.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "paypal-auth-assertion": authAssertion,
      "paypal-request-id": "pp-p12-ext-untagged-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({ amount: { currency_code: "CAD", value: "10.00" } }),
  });
  assert.equal(extUntaggedRes.status, 201);
  const extUntagged = await extUntaggedRes.json() as { id: string };
  const acceptExtUntagged = await resolveAmbiguousPayPalRefund(f.freshGateway(), {
    operationKey: key2,
    refundId: extUntagged.id,
    actor: "ops@merchant.test",
    reason: "Bind verified untagged dashboard refund for attempt 2",
  }, call);
  assert.ok(acceptExtUntagged.ok && acceptExtUntagged.value.id === extUntagged.id);
});
