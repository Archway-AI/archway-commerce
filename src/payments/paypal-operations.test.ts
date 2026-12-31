import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { paymentSnapshots, providerOperations } from "../db/schema.ts";
import { drainProviderEvents } from "../ops/provider-replay-worker.ts";
import { registerMerchantAccount, registerPaymentAccount } from "./accounts.ts";
import { FakePayPal } from "./fake-paypal.ts";
import { createPayPalGateway, paypalResponseSnapshotId } from "./paypal-adapter.ts";
import { PayPalClient } from "./paypal-client.ts";
import type { Purchase, Result } from "./port.ts";

const call = { timeoutMs: 2_000, retries: 0 } as const;

async function unwrap<T>(promise: Result<T>): Promise<T> {
  const r = await promise;
  assert.ok(r.ok, JSON.stringify(r.ok ? null : r.error));
  return r.value;
}

test("PayPal gateway persists operations in cm__provider_operations and recovers across fresh instances after crash/timeout", async (t) => {
  const { admin: { db: adminDb }, app: { db: appDb } } = await restrictedTestDatabase(t, "paypal_ops");
  const { orgId } = await seedShop(adminDb);
  const account = await withOrg(orgId, () => registerPaymentAccount(adminDb, orgId, {
    paymentProvider: "paypal", merchantRef: "SELLER_OPS", live: false, accepting: true,
  }));
  const merchant = await withOrg(orgId, () => registerMerchantAccount(adminDb, orgId, {
    providerAccountId: account.id, externalRef: "SELLER_OPS", isDefault: true,
  }));
  const route = {
    orgId,
    paymentProvider: "paypal" as const,
    accountId: account.id,
    merchantAccountId: merchant.id,
    live: false,
  };

  let clock = Date.parse("2026-12-21T12:00:00Z");
  const now = () => clock;
  const fake = new FakePayPal(now);
  const freshGateway = () => createPayPalGateway(
    route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", fetch: fake.fetch, now }),
    { db: appDb, now },
  );

  // 1. Auto-capture flow: createSession -> interrupted confirm -> fresh instance recovers via findOperation -> interrupted refund -> fresh instance retries & converges.
  const createKey = "pp-create-" + randomUUID();
  const confirmKey = "pp-confirm-" + randomUUID();
  const refundKey = "pp-refund-" + randomUUID();
  const purchase: Purchase = {
    key: createKey,
    checkoutId: "chk-" + randomUUID(),
    snapshotId: "snap-1",
    method: "paypal",
    capture: "auto",
    amount: { currency: "USD", minor: 2500n },
    returnUrl: "https://shop.example/return",
  };

  const gw1 = freshGateway();
  const session = await unwrap(gw1.createSession(purchase, call));
  assert.ok(session.id);

  // Fresh gateway instance immediately finds the persisted createSession operation and replays idempotently without hitting PayPal again.
  const requestsBeforeReplay = fake.requests.length;
  const gw2 = freshGateway();
  const replayedSession = await unwrap(gw2.createSession(purchase, call));
  assert.deepEqual(replayedSession, session);
  assert.equal(fake.requests.length, requestsBeforeReplay, "confirmed createSession replays from DB without calling PayPal");

  const foundCreate = await unwrap(gw2.findOperation(createKey, call));
  assert.ok(foundCreate && "state" in foundCreate);
  assert.equal(foundCreate.sessionId, session.id);
  assert.equal(foundCreate.amount.minor, 2500n);

  // Same key with mismatched amount is refused as conflict before touching PayPal.
  const conflict = await gw2.createSession({ ...purchase, amount: { currency: "USD", minor: 9999n } }, call);
  assert.equal(conflict.ok, false);
  assert.equal(!conflict.ok && conflict.error.code, "conflict");
  assert.equal(fake.requests.length, requestsBeforeReplay);

  // Approve order, then simulate a network timeout AFTER PayPal captures the order.
  fake.approve(session.id);
  fake.fault("timeout", /\/capture$/);
  const timedOutConfirm = await gw2.confirm({ key: confirmKey, sessionId: session.id, token: session.id }, call);
  assert.equal(timedOutConfirm.ok, false);
  assert.deepEqual(!timedOutConfirm.ok && timedOutConfirm.error, { kind: "retryable", code: "timeout", outcome: "unknown" });

  // Verify the op row was persisted in "unknown" state before restart.
  const [unknownConfirmRow] = await adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, confirmKey)));
  assert.equal(unknownConfirmRow.state, "unknown");
  assert.equal(unknownConfirmRow.operation, "confirm");

  // Brand-new gateway instance (simulating process restart) reconciles the interrupted confirm via findOperation!
  const gw3 = freshGateway();
  const recoveredPayment = await unwrap(gw3.findOperation(confirmKey, call));
  assert.ok(recoveredPayment && "state" in recoveredPayment);
  assert.equal(recoveredPayment.state, "paid");
  assert.ok(recoveredPayment.paymentId);
  assert.equal(recoveredPayment.amount.minor, 2500n);

  const [confirmedRow] = await adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, confirmKey)));
  assert.equal(confirmedRow.state, "confirmed");
  assert.equal(confirmedRow.remoteId, recoveredPayment.paymentId);

  // Now interrupt a refund mid-flight with timeout, then retry on a fresh gateway instance.
  fake.fault("timeout", /\/refund$/);
  const timedOutRefund = await gw3.refund({
    key: refundKey,
    paymentId: recoveredPayment.paymentId,
    amount: { currency: "USD", minor: 1000n },
  }, call);
  assert.equal(timedOutRefund.ok, false);
  assert.deepEqual(!timedOutRefund.ok && timedOutRefund.error, { kind: "retryable", code: "timeout", outcome: "unknown" });

  const gw4 = freshGateway();
  const recoveredRefund = await unwrap(gw4.refund({
    key: refundKey,
    paymentId: recoveredPayment.paymentId,
    amount: { currency: "USD", minor: 1000n },
  }, call));
  assert.equal(recoveredRefund.status, "succeeded");
  assert.equal(recoveredRefund.amount.minor, 1000n);

  // A fifth fresh instance looks up the persisted refund via findOperation and sees attemptFence incremented.
  const gw5 = freshGateway();
  assert.deepEqual(await unwrap(gw5.findOperation(refundKey, call)), recoveredRefund);
  const [refundOp] = await adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, refundKey)));
  assert.equal(refundOp.state, "confirmed");
  assert.equal(refundOp.remoteId, recoveredRefund.id);
  assert.equal(refundOp.attemptFence, 2);

  // 2. Manual-capture flow: interrupted capture and interrupted void both persist and recover on fresh instances.
  const manualSession = await unwrap(gw5.createSession({
    ...purchase, key: "pp-manual-create-" + randomUUID(), checkoutId: "chk-" + randomUUID(), capture: "manual",
  }, call));
  fake.approve(manualSession.id);
  const authorized = await unwrap(gw5.confirm({
    key: "pp-manual-confirm-" + randomUUID(), sessionId: manualSession.id, token: manualSession.id,
  }, call));
  assert.equal(authorized.state, "authorized");
  assert.ok(authorized.paymentId);

  const captureKey = "pp-capture-" + randomUUID();
  fake.fault("timeout", /\/capture$/);
  const timedOutCapture = await gw5.capture({
    key: captureKey, paymentId: authorized.paymentId, amount: { currency: "USD", minor: 1500n },
  }, call);
  assert.equal(timedOutCapture.ok, false);

  const gw6 = freshGateway();
  const recoveredCapture = await unwrap(gw6.findOperation(captureKey, call));
  assert.ok(recoveredCapture && "state" in recoveredCapture);
  assert.equal(recoveredCapture.state, "paid");
  assert.equal(recoveredCapture.amount.minor, 1500n);

  // Manual void flow: persist and recover after restart.
  const voidSession = await unwrap(gw6.createSession({
    ...purchase, key: "pp-void-create-" + randomUUID(), checkoutId: "chk-" + randomUUID(), capture: "manual",
  }, call));
  fake.approve(voidSession.id);
  const authToVoid = await unwrap(gw6.confirm({
    key: "pp-void-confirm-" + randomUUID(), sessionId: voidSession.id, token: voidSession.id,
  }, call));
  assert.ok(authToVoid.paymentId);

  const voidKey = "pp-void-" + randomUUID();
  fake.fault("timeout", /\/void$/);
  const timedOutVoid = await gw6.void({ key: voidKey, paymentId: authToVoid.paymentId }, call);
  assert.equal(timedOutVoid.ok, false);

  const gw7 = freshGateway();
  const recoveredVoid = await unwrap(gw7.findOperation(voidKey, call));
  assert.ok(recoveredVoid && "state" in recoveredVoid);
  assert.equal(recoveredVoid.state, "voided");
  assert.equal(recoveredVoid.paymentId, authToVoid.paymentId);

  // Simulated hard crash leaving an op in state="sent": rejected while lease is active, taken over once lease expires.
  const crashKey = "pp-crash-sent-" + randomUUID();
  const crashPurchase = { ...purchase, key: crashKey, checkoutId: "chk-" + randomUUID() };
  // Seed a "sent" row by calling createSession, then forcing state="sent" with active lease.
  await unwrap(gw7.createSession(crashPurchase, call));
  await adminDb.update(providerOperations)
    .set({ state: "sent", leaseUntil: new Date(clock + 5_000), remoteId: null })
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, crashKey)));

  const gw8 = freshGateway();
  const busy = await gw8.createSession(crashPurchase, call);
  assert.equal(busy.ok, false);
  assert.deepEqual(!busy.ok && busy.error, { kind: "retryable", code: "unavailable", outcome: "unknown" });

  // Advance clock past lease expiry -> fresh instance takes over and converges!
  clock += 6_000;
  const takenOver = await unwrap(gw8.createSession(crashPurchase, call));
  assert.ok(takenOver.id);
});

test("PayPal persistWrite handles concurrent keys without 23505, fails closed on missing confirmed snapshot, recovers refund/createSession/PARTIALLY_CAPTURED, and drains stuck ops via provider-replay-worker", async (t) => {
  const { admin: { db: adminDb }, app: { db: appDb } } = await restrictedTestDatabase(t, "paypal_ops_p0p1");
  const { orgId } = await seedShop(adminDb);
  const account = await withOrg(orgId, () => registerPaymentAccount(adminDb, orgId, {
    paymentProvider: "paypal", merchantRef: "SELLER_P0P1", live: false, accepting: true,
  }));
  const merchant = await withOrg(orgId, () => registerMerchantAccount(adminDb, orgId, {
    providerAccountId: account.id, externalRef: "SELLER_P0P1", isDefault: true,
  }));
  const route = {
    orgId,
    paymentProvider: "paypal" as const,
    accountId: account.id,
    merchantAccountId: merchant.id,
    live: false,
  };
  let clock = Date.parse("2026-12-21T14:00:00Z");
  const now = () => clock;
  const fake = new FakePayPal(now);
  const freshGateway = () => createPayPalGateway(
    route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", fetch: fake.fetch, now }),
    { db: appDb, now },
  );

  // 1. Concurrent persistWrite with identical key never crashes with PG 23505 and creates at most 1 PayPal order.
  const raceKey = "pp-race-" + randomUUID();
  const racePurchase: Purchase = {
    key: raceKey, checkoutId: "chk-" + randomUUID(), snapshotId: "snap-race",
    method: "paypal", capture: "auto", amount: { currency: "USD", minor: 2000n }, returnUrl: "https://shop.example/return",
  };
  const [r1, r2] = await Promise.all([
    freshGateway().createSession(racePurchase, call),
    freshGateway().createSession(racePurchase, call),
  ]);
  const oks = [r1, r2].filter(r => r.ok);
  assert.ok(oks.length >= 1, "at least one concurrent caller must succeed");
  for (const r of [r1, r2]) {
    if (!r.ok) assert.deepEqual(r.error, { kind: "retryable", code: "unavailable", outcome: "unknown" });
  }
  assert.equal(fake.orders.size, 1, "concurrent createSession must only create one PayPal order");

  // 2. Confirmed op whose response snapshot is missing MUST fail closed with conflict instead of re-executing.
  const [confirmedRaceOp] = await adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, raceKey)));
  assert.equal(confirmedRaceOp.state, "confirmed");
  await adminDb.delete(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, orgId),
    eq(paymentSnapshots.id, paypalResponseSnapshotId(confirmedRaceOp.requestDigest)),
  ));
  const reqCountBeforeConflict = fake.requests.length;
  const closed = await freshGateway().createSession(racePurchase, call);
  assert.equal(closed.ok, false);
  assert.equal(!closed.ok && closed.error.code, "conflict");
  assert.equal(fake.requests.length, reqCountBeforeConflict, "missing response snapshot must fail closed without calling PayPal");

  // 3. Crash-recovery via findOperation() for "createSession" after timeout.
  const lostCreateKey = "pp-lost-create-" + randomUUID();
  const lostCreatePurchase: Purchase = {
    key: lostCreateKey, checkoutId: "chk-" + randomUUID(), snapshotId: "snap-lost",
    method: "paypal", capture: "auto", amount: { currency: "USD", minor: 3000n }, returnUrl: "https://shop.example/return",
  };
  fake.fault("timeout", /\/v2\/checkout\/orders$/);
  const timedOutCreate = await freshGateway().createSession(lostCreatePurchase, call);
  assert.equal(timedOutCreate.ok, false);
  const ordersCountAfterLostCreate = fake.orders.size;
  const recoveredCreate = await unwrap(freshGateway().findOperation(lostCreateKey, call));
  assert.ok(recoveredCreate && "state" in recoveredCreate);
  assert.equal(recoveredCreate.state, "open");
  assert.ok(recoveredCreate.sessionId);
  assert.equal(fake.orders.size, ordersCountAfterLostCreate, "createSession findOperation recovery must reuse idempotent PayPal order");
  const reqsBeforeSessionReplay = fake.requests.length;
  const replayedAfterRecover = await unwrap(freshGateway().createSession(lostCreatePurchase, call));
  assert.equal(replayedAfterRecover.id, recoveredCreate.sessionId);
  assert.equal(fake.requests.length, reqsBeforeSessionReplay, "confirmed createSession after recovery replays from DB");

  // 4. Crash-recovery via findOperation() for "refund" (including two equal-amount partial refunds on the same capture!).
  fake.approve(recoveredCreate.sessionId);
  const paid = await unwrap(freshGateway().confirm({
    key: "pp-paid-" + randomUUID(), sessionId: recoveredCreate.sessionId, token: recoveredCreate.sessionId,
  }, call));
  assert.ok(paid.paymentId);
  const ref1Key = "pp-ref1-" + randomUUID();
  const ref1 = await unwrap(freshGateway().refund({ key: ref1Key, paymentId: paid.paymentId, amount: { currency: "USD", minor: 1000n } }, call));

  // Second equal-amount refund times out after PayPal creates it; findOperation must match the unclaimed refund, not ref1!
  const ref2Key = "pp-ref2-" + randomUUID();
  fake.fault("timeout", /\/refund$/);
  const timedOutRef2 = await freshGateway().refund({ key: ref2Key, paymentId: paid.paymentId, amount: { currency: "USD", minor: 1000n } }, call);
  assert.equal(timedOutRef2.ok, false);
  const recoveredRef2 = await unwrap(freshGateway().findOperation(ref2Key, call));
  assert.ok(recoveredRef2 && "status" in recoveredRef2);
  assert.equal(recoveredRef2.status, "succeeded");
  assert.equal(recoveredRef2.amount.minor, 1000n);
  assert.notEqual(recoveredRef2.id, ref1.id, "must exclude already-claimed refund IDs when recovering equal-amount partial refunds");

  // 5. PARTIALLY_CAPTURED authorization lookup via retrievePayment and findOperation("capture").
  const partialSession = await unwrap(freshGateway().createSession({
    ...lostCreatePurchase, key: "pp-part-sess-" + randomUUID(), checkoutId: "chk-" + randomUUID(), capture: "manual",
  }, call));
  fake.approve(partialSession.id);
  const partialAuth = await unwrap(freshGateway().confirm({
    key: "pp-part-auth-" + randomUUID(), sessionId: partialSession.id, token: partialSession.id,
  }, call));
  assert.ok(partialAuth.paymentId);
  const partialCapKey = "pp-part-cap-" + randomUUID();
  fake.fault("timeout", /\/capture$/);
  const timedOutPartCap = await freshGateway().capture({
    key: partialCapKey, paymentId: partialAuth.paymentId, amount: { currency: "USD", minor: 1200n },
  }, call);
  assert.equal(timedOutPartCap.ok, false);
  // Simulate PayPal reporting PARTIALLY_CAPTURED on the authorization resource.
  fake.authorizations.get(partialAuth.paymentId)!.status = "PARTIALLY_CAPTURED";
  const retrievedPartial = await unwrap(freshGateway().retrievePayment(partialAuth.paymentId, call));
  assert.equal(retrievedPartial.state, "paid");
  assert.ok(retrievedPartial.chargeId, "PARTIALLY_CAPTURED auth lookup must resolve capture chargeId");
  assert.equal(retrievedPartial.amount.minor, 1200n);

  const recoveredPartCap = await unwrap(freshGateway().findOperation(partialCapKey, call));
  assert.ok(recoveredPartCap && "state" in recoveredPartCap);
  assert.equal(recoveredPartCap.state, "paid");
  assert.equal(recoveredPartCap.chargeId, retrievedPartial.chargeId);
  assert.equal(recoveredPartCap.amount.minor, 1200n);

  // 6. provider-replay-worker drainProviderEvents polls stuck unknown & expired-lease sent PayPal ops via findOperation().
  const workerSession = await unwrap(freshGateway().createSession({
    ...lostCreatePurchase, key: "pp-worker-sess-" + randomUUID(), checkoutId: "chk-" + randomUUID(), capture: "auto",
  }, call));
  fake.approve(workerSession.id);
  const workerConfirmKey = "pp-worker-conf-" + randomUUID();
  fake.fault("timeout", /\/capture$/);
  const workerTimedOut = await freshGateway().confirm({
    key: workerConfirmKey, sessionId: workerSession.id, token: workerSession.id,
  }, call);
  assert.equal(workerTimedOut.ok, false);
  // Also simulate an expired-lease "sent" refund op on the earlier paid capture.
  const workerRefKey = "pp-worker-ref-" + randomUUID();
  fake.fault("timeout", /\/refund$/);
  assert.equal((await freshGateway().refund({ key: workerRefKey, paymentId: paid.paymentId, amount: { currency: "USD", minor: 500n } }, call)).ok, false);
  await adminDb.update(providerOperations)
    .set({ state: "sent", leaseUntil: new Date(Date.now() - 60_000), nextDueAt: null })
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, workerRefKey)));

  await drainProviderEvents(adminDb, {
    scheduledRegistry: async () => new Map([[merchant.id, freshGateway()]]),
  }, orgId);

  const [workerConfirmRow] = await adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, workerConfirmKey)));
  assert.equal(workerConfirmRow.state, "confirmed", "provider-replay-worker must recover stuck unknown PayPal confirm op");
  assert.ok(workerConfirmRow.remoteId);

  const [workerRefRow] = await adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, workerRefKey)));
  assert.equal(workerRefRow.state, "confirmed", "provider-replay-worker must recover stuck expired-lease sent PayPal refund op");
  assert.ok(workerRefRow.remoteId);
});
