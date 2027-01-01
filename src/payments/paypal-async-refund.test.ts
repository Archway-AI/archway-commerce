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
  checkouts,
  inventoryReservations,
  orders,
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
  createPayPalGateway,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_CAPTURE_PENDING_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING,
  paypalAmbiguousCandidatesSnapshotId,
  paypalExternalRefundSnapshotId,
  paypalOperationDigest,
  paypalPostCaptureObservationSnapshotId,
  paypalRequestSnapshotId,
  paypalResponseSnapshotId,
  paypalSettlementSnapshotId,
  resolveAmbiguousPayPalRefund,
} from "./paypal-adapter.ts";
import { PayPalClient } from "./paypal-client.ts";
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
    fake,
    deps,
    app,
    freshGateway,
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
  const resolvedSingle = await f.freshGateway().findOperation(legacyKey1, call);
  assert.ok(resolvedSingle.ok && resolvedSingle.value && "status" in resolvedSingle.value);
  assert.equal(resolvedSingle.value.id, legacyRefund.id);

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

  await pollPayPalOperations(f.appDb, f.freshGateway(), new Date(f.now() + 1_000));
  const matchOrders = await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.orgId), eq(orders.checkoutId, chkMatch.id)));
  assert.equal(matchOrders.length, 1);
  assert.equal(matchOrders[0].financialStatus, "paid");
  const [matchOpDone] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.orgId), eq(providerOperations.operationKey, matchKey)));
  assert.equal(matchOpDone.state, "confirmed");
  assert.equal(matchOpDone.lastErrorCode, null);
  assert.equal(matchOpDone.nextDueAt, null);
});
