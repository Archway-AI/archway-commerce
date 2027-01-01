import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { saveVaultedPaymentMethod } from "../subscriptions/payment-methods.ts";
import { checkoutDepsFromEnv } from "../checkout/config.ts";
import { opsHealth } from "../ops/health.ts";
import { drainProviderEvents } from "../ops/provider-replay-worker.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { newCart } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import {
  checkouts, customerPaymentMethods, disputes, orders, outbox, paymentTransactions, providerEvents, providerOperations, refunds,
  subscriptionContracts, subscriptionCycleCharges,
} from "../db/schema.ts";
import { runDueMitCycles } from "../subscriptions/mit-scheduler.ts";
import { fixture } from "../subscriptions/p2c-support.ts";
import { acceptedThreeDSecure, authenticationId, issuerCountry, transport } from "./braintree-sdk.ts";
import { braintreeGateway } from "./braintree-adapter.ts";
import { pollBraintreeTransactions, reconcileUnknownBraintreeMitClaim } from "./braintree-poller.ts";
import { FakeBraintree } from "./fake-braintree.ts";
import type { Result } from "./port.ts";

const credentials = {
  merchantId: "test",
  merchantAccountId: "test",
  environment: "sandbox",
  publicKey: "fake_public",
  privateKey: "fake_private",
  citProfileVerified: true,
  transactionSource: "recurring_first",
} as const;
const options = { timeoutMs: 4000, retries: 0 } as const;
const amount = { minor: 1234n, currency: "CAD" };
async function value<T>(request: Result<T>) {
  const result = await request;
  assert.equal(result.ok, true, result.ok ? "" : result.error.code);
  return result.value;
}

async function setup(t: TestContext) {
  const f = await fixture(t, "braintree");
  const { shop, db, orgId, admin, route, now } = f;
  const fake = new FakeBraintree("test", "CAD");
  fake.now = now;
  fake.seedMethod("original", "shopper");
  const opts = { gateway: fake, now: () => now };
  const gateway = braintreeGateway(db, route, credentials, opts);
  assert.equal(gateway.capabilities.supportsPayoutSync, false);
  async function open(capture: "manual" | "auto" = "auto", consentId?: string) {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    const checkoutId = randomUUID();
    await admin
      .insert(checkouts)
      .values({
        orgId,
        id: checkoutId,
        cartId: cart.id,
        cartVersion: 1,
        lines: [],
        subtotalMinor: amount.minor,
        totalMinor: amount.minor,
        currency: amount.currency,
        checkoutHandle: randomUUID(),
        paymentProvider: "braintree",
        providerAccountId: route.accountId,
        merchantAccountId: route.merchantAccountId,
        expiresAt: new Date(now.getTime() + 600_000),
      });
    const session = await value(
      gateway.createSession(
        {
          key: randomUUID(),
          checkoutId,
          amount,
          method: "embedded",
          capture,
          returnUrl: "https://example.test",
          snapshotId: checkoutId,
          consentId,
        },
        options,
      ),
    );
    assert.match(session.id, /^bt_sess_/);
    assert.ok(session.clientRef);
    return { key: randomUUID(), sessionId: session.id, token: fake.nonce() };
  }
  async function authorize(capture: "auto" | "manual") {
    const p = await open(capture);
    await gateway.findNonce(p.token);
    const token = fake.authenticate(p.token, { jti: randomUUID(), amountMinor: String(amount.minor), currency: amount.currency });
    const id = authenticationId((await gateway.findNonce(token))!.threeDSecureInfo);
    assert.ok(id);
    return { ...p, token, threeDSecureRequired: true, threeDSecureAuthenticationId: id };
  }
  const run = () => runDueMitCycles(db, orgId, new Map([[route.merchantAccountId, gateway]]), now);
  const claim = async () => (await admin.select().from(subscriptionCycleCharges))[0];
  return { ...f, gateway, fake, open, authorize, run, claim, opts };
}

test("Embedded sales, manual partial capture, void vs settlement refund and forced RLS", async (t) => {
  const { gateway, open, fake, db } = await setup(t);
  const manual = await open("manual");
  const auth = await value(gateway.confirm(manual, options));
  assert.equal(auth.state, "authorized");
  assert.equal(fake.sales[0].amount, "12.34");
  const paymentId = auth.paymentId!;
  assert.equal((await value(gateway.capture({ key: randomUUID(), paymentId, amount: { ...amount, minor: 1000n } }, options))).state, "paid");
  fake.settle(paymentId);
  const partial = { key: randomUUID(), paymentId, amount: { ...amount, minor: 333n } };
  const credit = await value(gateway.refund(partial, options));
  assert.equal(credit.status, "pending");
  assert.equal(fake.transactions.get(credit.id)?.amount, "3.33");
  assert.equal((await value(gateway.refund(partial, options))).id, credit.id);
  assert.equal((await gateway.refund({ ...partial, amount }, options)).ok, false);
  await value(gateway.refund({ ...partial, key: randomUUID(), amount: { ...amount, minor: 667n } }, options));
  const second = await value(gateway.confirm(await open("manual"), options));
  assert.equal((await value(gateway.void({ key: randomUUID(), paymentId: second.paymentId! }, options))).state, "voided");
  for (const method of ["paypal", "venmo"] as const) {
    const sale = { ...(await open()), token: fake.nonce(method) };
    const wallet = await value(gateway.confirm(sale, options));
    assert.equal((await value(gateway.retrieveSessionStatus(sale.sessionId, options))).state, "paid");
    assert.equal(fake.transactions.get(wallet.paymentId!)?.method, method);
    const refund = await value(gateway.refund({ key: randomUUID(), paymentId: wallet.paymentId!, amount }, options));
    assert.equal(refund.id, wallet.paymentId);
    assert.equal((await value(gateway.retrievePayment(wallet.paymentId!, options))).state, "voided");
  }
  await withOrg(randomUUID(), async () => {
    assert.equal((await db.select().from(providerOperations)).length, 0);
    assert.equal((await gateway.retrievePayment(paymentId, options)).ok, false);
  });
});

test("Braintree capture and full refund accept 10 and 10.00 as the same CAD amount", async (t) => {
  const { gateway, open, fake } = await setup(t);
  const auth = await value(gateway.confirm(await open("manual"), options));
  const paymentId = auth.paymentId!;
  const captureAmount = { minor: 1000n, currency: "CAD" };
  const submit = fake.transaction.submitForSettlement;
  fake.transaction.submitForSettlement = async (id, decimal) => {
    assert.equal(decimal, "10.00");
    const result = await submit(id, decimal);
    result.transaction!.amount = "10";
    fake.transactions.get(id)!.amount = "10";
    return result;
  };
  const captured = await value(gateway.capture({ key: randomUUID(), paymentId, amount: captureAmount }, options));
  assert.deepEqual(captured.amount, captureAmount);
  const refunded = await value(gateway.refund({ key: randomUUID(), paymentId, amount: captureAmount }, options));
  assert.equal(refunded.status, "succeeded");
  assert.equal(fake.transactions.get(paymentId)?.status, "voided");
});

test("Verified first CIT gates Vault and never persists grants or payment nonces", async (t) => {
  const { gateway, open, fake, db, route, opts, consent, admin, customerId, orgId, contract, now, run, claim } = await setup(t);
  const p = await open("auto", consent.id);
  const grant = await value(gateway.clientToken({ ...options, sessionId: p.sessionId }));
  assert.equal(grant.storeInVaultOnSuccess, true);
  const unverified = braintreeGateway(db, route, { ...credentials, citProfileVerified: false }, opts);
  assert.deepEqual(await unverified.confirm(p, options), { ok: false, error: { kind: "provider", code: "configuration", unknown: false } });
  assert.equal(fake.sales.length, 0);
  const [a, b] = await Promise.all([gateway.confirm(p, options), gateway.confirm({ ...p, key: randomUUID() }, options)]);
  assert.equal(Number(a.ok) + Number(b.ok), 1);
  assert.equal(fake.sales.length, 1);
  assert.equal(fake.sales[0].transactionSource, "recurring_first");
  assert.equal(fake.sales[0].options.storeInVaultOnSuccess, grant.storeInVaultOnSuccess);
  const vault = await value(gateway.vault({ key: randomUUID(), sessionId: p.sessionId, consentId: consent.id }, options));
  assert.ok(vault.customerId && vault.methodId && vault.networkTxId);
  assert.equal(JSON.stringify(await admin.select().from(providerOperations)).includes(p.token), false);
  const saved = await withOrg(orgId, () =>
    db.transaction((tx) =>
      saveVaultedPaymentMethod(tx, orgId, route, {
        customerId,
        consentId: vault.consentId,
        verified: true,
        verifiedAt: now,
        providerCustomerId: vault.customerId,
        providerPaymentMethodId: vault.methodId,
        networkTxId: vault.networkTxId,
        brand: "visa",
        last4: "4242",
        expMonth: 12,
        expYear: 2035,
      }),
    ),
  );
  await admin
    .update(subscriptionContracts)
    .set({
      customerPaymentMethodId: saved.id,
      providerPaymentMethodId: saved.providerPaymentMethodId,
      providerCustomerId: saved.providerCustomerId,
    })
    .where(eq(subscriptionContracts.id, contract.id));
  await run();
  assert.equal((await claim()).claimState, "paid");
  assert.equal(fake.sales[1].paymentMethodToken, vault.methodId);
  assert.equal(fake.sales[1].networkTransactionId, vault.networkTxId);
});

test("Braintree confirmation includes collector data in replay checks without recording it in operation facts", async (t) => {
  const { gateway, open, fake, admin } = await setup(t);
  const marker = randomUUID();
  const request = { ...(await open()), deviceData: JSON.stringify({ correlation_id: marker }) };
  for (const deviceData of ["invalid", "null", "[]", JSON.stringify({ id: "é".repeat(4096) })]) {
    const invalid = await gateway.confirm({ ...request, deviceData }, options);
    assert.ok(!invalid.ok && invalid.error.code === "invalid");
  }
  const sale = await value(gateway.confirm(request, options));
  assert.deepEqual(await value(gateway.confirm(request, options)), sale);
  const changed = await gateway.confirm({ ...request, deviceData: "{}" }, options);
  assert.ok(!changed.ok && changed.error.code === "conflict");
  assert.equal(fake.sales.length, 1);
  assert.equal(fake.sales[0].deviceData, request.deviceData);
  assert.ok(!JSON.stringify(await admin.select().from(providerOperations)).includes(marker));
});

test("Venmo sales alone carry the configured profile id; card and PayPal sales never do", async (t) => {
  const { open, fake, db, route, opts } = await setup(t);
  const profileId = "1953896702662410263";
  fake.requireVenmoProfileId = profileId;
  const unbound = braintreeGateway(db, route, credentials, opts);
  const bare = { ...(await open()), token: fake.nonce("venmo") };
  const refused = await unbound.confirm({ ...bare, method: "venmo" }, options);
  assert.ok(!refused.ok && refused.error.kind === "provider");
  assert.equal(fake.sales[0].options.venmo, undefined);
  const gateway = braintreeGateway(db, route, { ...credentials, venmoProfileId: profileId }, opts);
  const venmo = { ...(await open()), token: fake.nonce("venmo"), method: "venmo" as const };
  assert.equal((await value(gateway.clientToken({ ...options, sessionId: venmo.sessionId }))).storeInVaultOnSuccess, false);
  assert.equal((await value(gateway.confirm(venmo, options))).state, "paid");
  assert.deepEqual(fake.sales.at(-1)!.options, { submitForSettlement: true, storeInVaultOnSuccess: false, venmo: { profileId } });
  for (const method of ["card", "paypal"] as const) {
    const sale = { ...(await open()), token: fake.nonce(method) };
    assert.equal((await value(gateway.confirm(sale, options))).state, "paid");
    assert.equal(fake.sales.at(-1)!.options.venmo, undefined);
  }
  const forged = await gateway.confirm({ ...(await open()), method: "paypal" as never }, options);
  assert.ok(!forged.ok && forged.error.code === "invalid");
});

test("MIT token_issuance enters dunning and the next attempt pays with a fresh key", async (t) => {
  const { fake, run, claim, now, admin } = await setup(t);
  fake.gatewayRejectNext = { reason: "token_issuance" };
  await run();
  const due = await claim();
  assert.equal(due.claimState, "retry_due");
  assert.equal(due.attemptNumber, 1);
  const [op] = await admin.select().from(providerOperations).where(eq(providerOperations.operationKey, fake.sales[0].orderId));
  assert.equal(op.state, "refused");
  now.setTime(due.nextAttemptAt!.getTime());
  await run();
  assert.equal((await claim()).claimState, "paid");
  assert.notEqual(fake.sales[1].orderId, fake.sales[0].orderId);
});

test("Nonce confirmation treats token_issuance as unsent and other gateway rejections as final declines", async (t) => {
  const { gateway, open, fake, admin } = await setup(t);
  fake.gatewayRejectNext = { reason: "token_issuance" };
  const venmo = { ...(await open()), token: fake.nonce("venmo"), method: "venmo" as const };
  assert.deepEqual(await gateway.confirm(venmo, options), { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unsent" } });
  const [op] = (await admin.select().from(providerOperations)).filter((row) => row.operationKey === venmo.key);
  assert.equal(op.state, "refused");
  assert.equal((await value(gateway.retrieveSessionStatus(venmo.sessionId, options))).state, "open");
  for (const reason of ["fraud", "duplicate", "risk_threshold", "avs", undefined]) {
    fake.gatewayRejectNext = reason ? { reason } : {};
    const result = await gateway.confirm({ ...(await open()), token: fake.nonce("venmo") }, options);
    assert.deepEqual(result, { ok: false, error: { kind: "decline", code: "other", final: true } }, String(reason));
  }
});

test("Bounded calls, immutable route, mode mismatch, replacement and digest conflicts", async (t) => {
  const { gateway, open, fake, db, route, opts } = await setup(t);
  assert.ok(Object.isFrozen(gateway.route));
  assert.throws(() => braintreeGateway(db, { ...route, live: true }, { ...credentials, environment: "production" }, { env: {} }));
  assert.throws(() => braintreeGateway(db, route, { ...credentials, environment: "production" }, opts));
  const p = await open();
  for (const timeoutMs of [0, -1, NaN, Infinity, 0.5]) assert.equal((await gateway.confirm(p, { ...options, timeoutMs })).ok, false);
  assert.equal((await gateway.confirm(p, { ...options, retries: 1 })).ok, false);
  fake.timeoutNext = true;
  assert.deepEqual(await gateway.confirm(p, { timeoutMs: 150, retries: 0 }), {
    ok: false,
    error: { kind: "retryable", code: "timeout", outcome: "unknown" },
  });
  assert.equal(await value(gateway.findOperation(p.key, options)), null);
  assert.equal((await value(gateway.retrieveSessionStatus(p.sessionId, options))).state, "processing");
  assert.equal((await gateway.expireSession({ key: randomUUID(), sessionId: p.sessionId }, options)).ok, false);
  for (const replacement of [p, { ...p, key: randomUUID() }, { ...p, token: fake.nonce() }]) {
    const result = await gateway.confirm(replacement, options);
    assert.ok(!result.ok && result.error.code === "conflict");
  }
  assert.equal(fake.sales.length, 0);
});

test("P2C scheduler posts one Vault renewal and follows its transaction to settlement", async (t) => {
  const { gateway, db, orgId, run, claim, fake, admin, now } = await setup(t);
  await run();
  const paid = await claim();
  assert.equal(paid.claimState, "paid");
  assert.equal(fake.sales[0].transactionSource, "recurring");
  assert.equal(fake.sales[0].paymentMethodToken, "original");
  assert.equal(fake.sales[0].networkTransactionId, "network");
  fake.settle(paid.providerPaymentId!);
  assert.equal(await pollBraintreeTransactions(db, gateway, orgId, now), 1);
  assert.equal(await pollBraintreeTransactions(db, gateway, orgId, now), 0);
  assert.equal((await admin.select().from(orders)).length, 1);
});

test("Unknown MIT never resends on empty search, escalates at 15 minutes, then books the verified sale once", async (t) => {
  const { gateway, db, orgId, run, claim, fake, admin, now } = await setup(t);
  fake.loseNextResponse = true;
  await run();
  const unknown = await claim();
  assert.equal(unknown.claimState, "unknown");
  const check = (ms: number) => reconcileUnknownBraintreeMitClaim(db, gateway, orgId, unknown.id, new Date(now.getTime() + ms));
  fake.hideSearchResults = true;
  assert.equal((await check(899_999)).escalate, false);
  assert.equal((await check(900_000)).escalate, true);
  await run();
  assert.equal(fake.sales.length, 1);
  fake.hideSearchResults = false;
  const tx = [...fake.transactions.values()][0];
  for (const change of [{ amount: "0.01" }, { currencyIsoCode: "USD" }, { customer: { id: "other" } }, { createdAt: new Date(0) }]) {
    fake.transactions.set(tx.id, { ...tx, ...change });
    assert.equal((await check(0)).escalate, true);
    assert.equal((await claim()).claimState, "unknown");
  }
  fake.transactions.set(tx.id, tx);
  await pollBraintreeTransactions(db, gateway, orgId, new Date(now.getTime() + 1_200_000));
  assert.equal((await claim()).claimState, "paid");
  assert.equal((await admin.select().from(orders)).length, 1);
  assert.equal(fake.sales.length, 1);
});

test("A settlement decline flags a booked renewal without rewriting the original sale", async (t) => {
  const { gateway, db, orgId, run, claim, fake, admin, now } = await setup(t);
  await run();
  const paid = await claim();
  fake.transactions.get(paid.providerPaymentId!)!.status = "settlement_declined";
  await pollBraintreeTransactions(db, gateway, orgId, now);
  const [order] = await admin.select().from(orders);
  assert.match(order.attentionReason ?? "", /settlement_declined/);
  assert.equal(order.financialStatus, "paid");
  assert.equal((await claim()).claimState, "paid");
  assert.equal(fake.sales.length, 1);
});

test("A refused sale is durable and cannot be replayed with a fresh nonce under the same key", async (t) => {
  const { gateway, open, fake, admin } = await setup(t);
  const p = await open();
  fake.declineNext = true;
  const failed = await gateway.confirm(p, options);
  assert.ok(!failed.ok && failed.error.kind === "decline");
  const [op] = await admin.select().from(providerOperations).where(eq(providerOperations.operationKey, p.key));
  assert.equal(op.state, "refused");
  assert.equal((await gateway.confirm({ ...p, token: fake.nonce() }, options)).ok, false);
  assert.equal(fake.sales.length, 1);
});

async function replayFixture(t: TestContext) {
  const { admin, db, orgId, route, run, fake } = await setup(t);
  await run();
  const [order] = await admin.select().from(orders);
  const paymentId = order.providerPaymentId!;
  const settings = { ...settingsFromEnv({}), braintree: credentials };
  const deps = checkoutDepsFromEnv({}, settings);
  const app = webhookRoutes(db, deps);
  let time = Date.now() - 60_000;
  async function post(kind: string, subject: string) {
    const timestamp = new Date(time += 1000).toISOString();
    const xml = `<notification><timestamp type="datetime">${timestamp}</timestamp><kind>${kind}</kind><subject>${subject}</subject></notification>`;
    const response = await withOrg(orgId, () => withShopSettings(orgId, settings, () =>
      app.request(`/webhooks/payments/braintree/${orgId}`, {
        method: "POST", body: new URLSearchParams(fake.signWebhook(xml)).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      })));
    assert.equal(response.status, 200, kind);
  }
  const drain = () => drainProviderEvents(db, deps, orgId);
  const backlog = () => withOrg(orgId, async () => (await opsHealth(db, { orgId })).stripeEvents);
  const readOrder = async () => (await admin.select().from(orders).where(eq(orders.id, order.id)))[0];
  const receipts = () => admin.select().from(providerEvents).where(eq(providerEvents.provider, "braintree"));
  return { admin, orgId, route, order, paymentId, post, drain, backlog, readOrder, receipts, saleAmount: fake.sales[0].amount };
}

function disputeSubject(paymentId: string) {
  return `<dispute><id>claim</id><amount-disputed>12.34</amount-disputed><currency-iso-code>CAD</currency-iso-code>
    <merchant-account-id>test</merchant-account-id><reply-by-date type="date">2027-04-01</reply-by-date>
    <transaction><id>${paymentId}</id></transaction></dispute>`;
}

test("Braintree replay exposes pending disputes, books one loss and flags a later win for reconciliation", async (t) => {
  const { admin, route, paymentId, post, drain, backlog, readOrder, receipts } = await replayFixture(t);
  const subject = disputeSubject(paymentId);
  await post("dispute_opened", subject);
  assert.deepEqual(await backlog(), { pending: 1, retrying: 0, deadLettered: 0 });
  assert.equal((await drain()).processed, 1);
  assert.deepEqual(await backlog(), { pending: 0, retrying: 0, deadLettered: 0 });
  const [opened] = await admin.select().from(disputes);
  assert.partialDeepStrictEqual(opened, {
    paymentProvider: "braintree", providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
    providerPaymentId: paymentId, providerDisputeId: "claim", stripeDisputeId: null,
    amountMinor: 1234n, currency: "CAD", outcome: null, evidenceDueBy: new Date("2027-04-01"),
  });
  assert.match((await readOrder()).attentionReason ?? "", /2027-04-01/);
  for (const kind of ["dispute_lost", "dispute_lost", "dispute_won"]) {
    await post(kind, subject);
    assert.equal((await drain()).processed, 1);
    const reason = (await readOrder()).attentionReason ?? "";
    assert.match(reason, kind === "dispute_lost" ? /lost/ : /reverse prior dispute loss/);
  }
  const rows = await admin.select().from(disputes);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "won");
  const losses = await admin.select().from(paymentTransactions).where(eq(paymentTransactions.kind, "dispute"));
  assert.equal(losses.length, 1);
  assert.partialDeepStrictEqual(losses[0], {
    provider: "braintree", providerObjectId: "claim", stripeObjectId: null, status: "succeeded", amountMinor: 1234n,
  });
  const topics = (await admin.select().from(outbox)).map(row => row.topic).filter(topic => topic.startsWith("disputes/"));
  assert.deepEqual(topics.sort(), ["disputes/create", "disputes/update", "disputes/update"]);
  const events = await receipts();
  assert.equal(events.length, 4);
  assert.ok(events.every(row => row.processedAt && !row.leaseUntil));
});

function creditSubject(paymentId: string) {
  return `<transaction><id>credit</id><type>credit</type>
    <refunded-transaction-id>${paymentId}</refunded-transaction-id><merchant-account-id>test</merchant-account-id>
    <currency-iso-code>CAD</currency-iso-code><amount>3.33</amount></transaction>`;
}

test("Braintree replay marks a declined credit failed on its parent order", async (t) => {
  const { admin, orgId, route, order, paymentId, post, drain, receipts } = await replayFixture(t);
  await admin.insert(refunds).values({
    orgId, id: randomUUID(), orderId: order.id, paymentProvider: "braintree",
    providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
    providerPaymentId: paymentId, providerRefundId: "credit", amountMinor: 333n, status: "pending",
  });
  await post("transaction_settlement_declined", creditSubject(paymentId));
  assert.equal((await drain()).processed, 1);
  assert.equal((await admin.select().from(refunds))[0].status, "failed");
  assert.ok((await receipts())[0].processedAt);
});

test("Braintree replay books a settled credit once and reverses it on a later decline", async (t) => {
  const { admin, paymentId, post, drain, readOrder } = await replayFixture(t);
  const subject = creditSubject(paymentId);
  for (let delivery = 0; delivery < 2; delivery++) {
    await post("transaction_settled", subject);
    assert.equal((await drain()).processed, 1);
    assert.equal((await readOrder()).refundedMinor, 333n);
  }
  const credits = await admin.select().from(paymentTransactions).where(eq(paymentTransactions.kind, "refund"));
  assert.equal(credits.length, 1);
  assert.partialDeepStrictEqual(credits[0], {
    provider: "braintree", providerObjectId: "credit", stripeObjectId: null, status: "succeeded", amountMinor: 333n,
  });
  await post("transaction_settlement_declined", subject);
  assert.equal((await drain()).processed, 1);
  const order = await readOrder();
  assert.equal(order.refundedMinor, 0n);
  assert.match(order.attentionReason ?? "", /settlement declined/i);
  assert.equal((await admin.select().from(refunds))[0].status, "failed");
});

test("Braintree replay flags a declined sale without rewriting the booked payment", async (t) => {
  const { paymentId, saleAmount, post, drain, readOrder, receipts } = await replayFixture(t);
  await post("transaction_settlement_declined", `<transaction><id>${paymentId}</id><type>sale</type>
    <merchant-account-id>test</merchant-account-id><currency-iso-code>CAD</currency-iso-code><amount>${saleAmount}</amount></transaction>`);
  assert.equal((await drain()).processed, 1);
  const order = await readOrder();
  assert.match(order.attentionReason ?? "", /declin/i);
  assert.equal(order.financialStatus, "paid");
  assert.ok((await receipts())[0].processedAt);
});

test("Braintree replay backs off on unknown orders and exposes dead letters", async (t) => {
  const { admin, post, drain, backlog, receipts } = await replayFixture(t);
  await post("dispute_opened", disputeSubject("missing"));
  for (const attempt of [1, 2, 3, 4]) {
    assert.equal((await drain()).failed, 1);
    const [event] = await receipts();
    assert.equal(event.attemptCount, attempt);
    assert.equal(event.processedAt, null);
    assert.equal(event.leaseUntil, null);
    assert.ok(event.nextAttemptAt);
    assert.equal((await backlog())?.retrying, 1);
    assert.equal((await drain()).skipped, 1);
    await admin.update(providerEvents).set({ nextAttemptAt: new Date(0) }).where(eq(providerEvents.eventId, event.eventId));
  }
  assert.equal((await drain()).deadLettered, 1);
  assert.deepEqual(await backlog(), { pending: 0, retrying: 0, deadLettered: 1 });
  assert.deepEqual(await admin.select().from(disputes), []);
});

test("Braintree replay respects an active receipt lease and rejects a mismatched merchant", async (t) => {
  const { admin, paymentId, post, drain, receipts } = await replayFixture(t);
  await post("dispute_lost", disputeSubject(paymentId));
  const [receipt] = await receipts();
  const key = eq(providerEvents.eventId, receipt.eventId);
  await admin.update(providerEvents).set({ leaseUntil: new Date(Date.now() + 60_000) }).where(key);
  assert.equal((await drain()).skipped, 1);
  const payload = receipt.payload as { route: object };
  await admin.update(providerEvents).set({
    leaseUntil: null, payload: { ...payload, route: { ...payload.route, merchantAccountId: randomUUID() } },
  }).where(key);
  assert.equal((await drain()).failed, 1);
  assert.equal((await receipts())[0].processedAt, null);
  assert.deepEqual(await admin.select().from(disputes), []);
});

test("Braintree replay of a redacted revocation does not revoke twice", async (t) => {
  const { admin, post, drain, receipts } = await replayFixture(t);
  await post("payment_method_revoked_by_customer", "<paypal-account><token>original</token><customer-id>shopper</customer-id></paypal-account>");
  const [receipt] = await receipts();
  assert.ok(receipt.processedAt);
  assert.doesNotMatch(JSON.stringify(receipt.payload), /original/);
  const method = async () => (await admin.select().from(customerPaymentMethods))[0];
  const revoked = await method();
  assert.ok(revoked.revokedAt);
  await admin.update(providerEvents).set({ processedAt: null }).where(eq(providerEvents.eventId, receipt.eventId));
  assert.equal((await drain()).processed, 1);
  assert.equal((await method()).version, revoked.version);
});

test("3DS SDK sends a merchant nonce lookup and required authorization, reads XML proof on lookup, sale and find", async t => {
  const info = `<three-d-secure-info><status>authenticate_successful</status>
    <liability-shifted type="boolean">true</liability-shifted><liability-shift-possible type="boolean">true</liability-shift-possible>
    <three-d-secure-authentication-id>auth</three-d-secure-authentication-id></three-d-secure-info>`;
  const nonce = `<payment-method-nonce><nonce>verified</nonce><type>CreditCard</type>
    <details><bin>411111</bin><last-two>11</last-two><country-of-issuance>Unknown</country-of-issuance></details>
    <bin-data><country-of-issuance>DEU</country-of-issuance></bin-data>${info}</payment-method-nonce>`;
  const transaction = `<transaction><id>txn</id><merchant-account-id>test</merchant-account-id><status>authorized</status>${info}</transaction>`;
  const calls = ["GET /merchants/test/payment_method_nonces/verified", "POST /merchants/test/transactions", "GET /merchants/test/transactions/txn"];
  t.mock.method(https, "request", (request: https.RequestOptions, respond: (response: Readable) => void) => {
    assert.equal(request.method + " " + request.path, calls.shift());
    let body = "";
    return Object.assign(new EventEmitter(), {
      setTimeout() {},
      write(chunk: string) { body += chunk; },
      end() {
        if (request.method === "POST") {
          const { transaction } = JSON.parse(body);
          assert.equal(transaction.payment_method_nonce, "verified");
          assert.deepEqual(transaction.options, { submit_for_settlement: false, three_d_secure: { required: true } });
        } else assert.equal(body, "");
        const xml = request.path?.endsWith("/verified") ? nonce : transaction;
        respond(Object.assign(Readable.from([Buffer.from(xml)]), { statusCode: 200, headers: { "content-type": "application/xml" } }));
      },
    });
  });
  const sdk = transport(credentials, 5000, new AbortController().signal);
  const row = await sdk.paymentMethodNonce.find("verified");
  assert.equal(row.type, "CreditCard");
  assert.equal(sdk.threeDSecureLinkageProven, false);
  assert.deepEqual(row.details, { bin: "411111", lastTwo: "11", countryOfIssuance: "Unknown" });
  assert.equal(issuerCountry(row), "DE");
  assert.deepEqual({ ...row.threeDSecureInfo }, {
    status: "authenticate_successful", liabilityShifted: true, liabilityShiftPossible: true, threeDSecureAuthenticationId: "auth",
  });
  const sale = await sdk.transaction.sale({
    amount: "12.34", merchantAccountId: "test", paymentMethodNonce: "verified", orderId: "order",
    options: { submitForSettlement: false, threeDSecure: { required: true } },
  });
  assert.deepEqual(sale.transaction?.threeDSecureInfo, row.threeDSecureInfo);
  assert.deepEqual((await sdk.transaction.find("txn")).threeDSecureInfo, row.threeDSecureInfo);
  assert.equal(calls.length, 0);
});

test("3DS recovery rechecks authorization proof after restart before automatic settlement and manual capture", async t => {
  const { authorize, fake, gateway, db, route, opts } = await setup(t);
  for (const shifted of [true, false]) {
    const request = await authorize("auto");
    fake.loseNextResponse = true;
    assert.equal((await gateway.confirm(request, options)).ok, false);
    const tx = [...fake.transactions.values()].find(tx => tx.orderId === request.key)!;
    assert.equal(tx.status, "authorized");
    tx.threeDSecureInfo!.liabilityShifted = shifted;
    const recovered = await braintreeGateway(db, route, credentials, opts).findOperation(request.key, options);
    assert.equal(recovered.ok, shifted);
    assert.equal(fake.transactions.get(tx.id)?.status, shifted ? "submitted_for_settlement" : "voided");
  }
  const manual = await value(gateway.confirm(await authorize("manual"), options));
  assert.equal(manual.state, "authorized");
  const paymentId = manual.paymentId!;
  fake.transactions.get(paymentId)!.threeDSecureInfo!.threeDSecureAuthenticationId = "different";
  assert.equal((await gateway.capture({ paymentId, key: randomUUID(), amount }, options)).ok, false);
  assert.equal(fake.transactions.get(paymentId)?.status, "voided");
});

test("3DS accepts shifted authentication or attempted authentication only", () => {
  assert.equal(acceptedThreeDSecure({ status: "lookup_enrolled", liabilityShifted: true }), false);
  assert.equal(acceptedThreeDSecure({ status: "authenticate_attempt_successful", liabilityShifted: true }), true);
});

test("3DS issuer detection reads card details and BIN data", async () => {
  const fake = new FakeBraintree();
  for (const [countryOfIssuance, expected] of [["FR", "FR"], ["FRA", "FR"], ["United Kingdom", "GB"], ["GBR", "GB"]]) {
    assert.equal(issuerCountry(await fake.findNonce(fake.nonce("card", { countryOfIssuance }))), expected);
    assert.equal(issuerCountry(await fake.findNonce(fake.nonce("card", undefined, { countryOfIssuance }))), expected);
  }
});

test("3DS refuses the right authentication value in a different transaction field", async t => {
  const { authorize, fake, gateway } = await setup(t);
  const request = await authorize("auto");
  assert.equal(request.threeDSecureAuthenticationId.field, "threeDSecureAuthenticationId");
  fake.nextSaleThreeDSecureInfo = {
    liabilityShifted: true, status: "authenticate_successful", acsTransactionId: request.threeDSecureAuthenticationId.value,
  };
  assert.equal((await gateway.confirm(request, options)).ok, false);
  assert.equal([...fake.transactions.values()][0].status, "voided");
});

test("3DS inspect voids a submitted payment missing its proof", async t => {
  const { authorize, fake, gateway } = await setup(t);
  const { paymentId } = await value(gateway.confirm(await authorize("auto"), options));
  const tx = fake.transactions.get(paymentId!)!;
  assert.equal(tx.status, "submitted_for_settlement");
  delete tx.threeDSecureInfo;
  assert.equal((await gateway.inspect(tx.id, options)).ok, false);
  assert.equal(fake.transactions.get(tx.id)?.status, "voided");
});

test("3DS confirm recovers a concurrent reconcile submission only for matching paid transactions", async t => {
  const { authorize, fake, gateway } = await setup(t);
  const submit = fake.transaction.submitForSettlement;
  for (const status of ["submitted_for_settlement", "settling", "settled"]) {
    const request = await authorize("auto");
    const reconciled = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    fake.transaction.submitForSettlement = async (id, decimal) => {
      fake.transaction.submitForSettlement = submit;
      ready.resolve();
      await reconciled.promise;
      return submit(id, decimal);
    };
    const confirming = gateway.confirm(request, options);
    await Promise.race([ready.promise, confirming.then(() => assert.fail("Authorization failed"))]);
    const recovered = await value(gateway.findOperation(request.key, options));
    assert.ok(recovered && "state" in recovered && recovered.state === "paid" && recovered.paymentId);
    const tx = fake.transactions.get(recovered.paymentId)!;
    tx.status = status;
    reconciled.resolve();
    assert.deepEqual(await value(confirming), recovered);
    assert.deepEqual(await value(gateway.confirm(request, options)), recovered);
    tx.amount = "12.33";
    assert.equal((await gateway.confirm(request, options)).ok, false);
    assert.equal((await gateway.findOperation(request.key, options)).ok, false);
    tx.amount = "12.34";
    tx.currencyIsoCode = "USD";
    assert.equal((await gateway.findOperation(request.key, options)).ok, false);
  }
  assert.equal(fake.sales.length, 3);
});

test("Braintree reconciles a lost finalization and attaches identical files once across retries", async t => {
  const { fake, gateway } = await setup(t);
  assert.equal(gateway.capabilities.supportsDisputeEvidence, true);
  fake.seedDispute("claim");
  const addFileEvidence = t.mock.method(fake.dispute, "addFileEvidence");
  const file = { filename: "receipt.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-123") } as const;
  let stored: string | undefined;
  const submit = (reconcile = false) => gateway.submitEvidence({
    reconcile, key: "evidence:claim:a1", disputeId: "claim", shippingCarrier: "UPS", shippingTrackingNumber: "1Z",
    attachments: [{ field: "shipping_documentation", ...file }, { field: "receipt", ...file }],
    persistFile: async (key, hash, upload) => {
      assert.equal(key, "evidence_file:claim:a1:0");
      assert.match(hash, /^[a-f0-9]{64}$/);
      return stored ??= await upload();
    },
  }, options);
  fake.finalizeError = 503;
  const unknown = { ok: false, error: { kind: "provider", code: "malformed", unknown: true } };
  assert.deepEqual(await submit(), unknown);
  fake.finalizeError = undefined;
  fake.loseNextResponse = true;
  assert.deepEqual(await submit(true), unknown);
  await value(submit(true));
  assert.deepEqual(fake.disputeCalls, ["find", "create", "addFileEvidence", "addTextEvidence", "addTextEvidence", "finalize", "find", "finalize", "find"]);
  assert.deepEqual(addFileEvidence.mock.calls[0].arguments, ["claim", { documentId: stored }]);
  assert.deepEqual(fake.disputes.get("claim")?.evidence, [
    { documentId: stored, category: undefined,
      url: `https://example.test/${stored}/evidence-${createHash("sha256").update(file.bytes).digest("hex")}.pdf` },
    { comment: "UPS", category: "CARRIER_NAME" },
    { comment: "1Z", category: "TRACKING_NUMBER" },
  ]);
});

test("Braintree refuses ineligible disputes, oversized text and 4xx errors definitively", async t => {
  const { fake, gateway } = await setup(t);
  const request = { key: "evidence:claim:a1", disputeId: "claim", productDescription: "book" };
  const refused = { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
  for (const status of ["expired", "accepted", "open"]) {
    fake.seedDispute("claim", status);
    assert.deepEqual(await gateway.submitEvidence({ ...request, reconcileOnly: status === "open" }, options), refused);
  }
  for (const status of ["disputed", "won", "lost"]) {
    fake.seedDispute("claim", status);
    assert.deepEqual(await gateway.submitEvidence(request, options), refused);
    await value(gateway.submitEvidence({ ...request, reconcile: true }, options));
  }
  assert.deepEqual(await gateway.submitEvidence({ ...request, productDescription: "x".repeat(20_001) }, options), refused);
  assert.deepEqual(fake.disputeCalls, Array(9).fill("find"));
  fake.seedDispute("claim");
  fake.finalizeError = 409;
  assert.deepEqual(await gateway.submitEvidence(request, options), refused);
});

test("Braintree preserves Control Panel drafts and refuses a different merchant before writes", async t => {
  const { fake, gateway } = await setup(t);
  fake.seedDispute("claim");
  const dispute = fake.disputes.get("claim")!;
  dispute.evidence.push({ comment: "unreviewed" });
  const submit = () => gateway.submitEvidence({ key: "evidence:claim:a1", disputeId: "claim", productDescription: "book" }, options);
  assert.deepEqual(await submit(), { ok: false, error: { kind: "provider", code: "saved_draft", unknown: false } });
  dispute.merchantAccountId = "other";
  assert.deepEqual(await submit(), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.deepEqual(fake.disputeCalls, ["find", "find"]);
});

test("Braintree retries rate limits without treating the submission as refused", async t => {
  const { fake, gateway } = await setup(t);
  fake.seedDispute("claim");
  t.mock.method(fake.dispute, "finalize", async () => { throw Object.assign(new Error(), { name: "tooManyRequestsError" }); });
  const result = await gateway.submitEvidence({ key: "evidence:claim:a1", disputeId: "claim", productDescription: "book" }, options);
  assert.deepEqual(result, { ok: false, error: { kind: "retryable", code: "rate", outcome: "unknown" } });
});

test("Braintree skips an attached file after interruption before local persistence", async t => {
  const { fake, gateway } = await setup(t);
  fake.seedDispute("claim");
  const file = { field: "receipt", filename: "receipt.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-123") } as const;
  const input = { key: "evidence:claim:a1", disputeId: "claim", attachments: [file] };
  const first = await gateway.submitEvidence({ ...input, persistFile: async (_key, _hash, upload) => {
    await upload();
    throw new Error("interrupted");
  } }, options);
  assert.equal(first.ok, false);
  await value(gateway.submitEvidence({ ...input, reconcile: true }, options));
  assert.deepEqual(fake.disputeCalls, ["find", "create", "addFileEvidence", "find", "finalize"]);
});

test("Braintree reconciles a named document but refuses to duplicate an unidentified file", async t => {
  const { fake, gateway } = await setup(t);
  const file = { field: "receipt", filename: "receipt.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-123") } as const;
  const input = { key: "evidence:claim:a1", disputeId: "claim", attachments: [file], reconcile: true };
  fake.seedDispute("claim");
  const evidence = fake.disputes.get("claim")!.evidence;
  evidence.push({ id: "ev", url: "https://example.test/opaque" });
  assert.deepEqual(await gateway.submitEvidence(input, options), {
    ok: false, error: { kind: "provider", code: "saved_draft", unknown: false },
  });
  evidence[0] = { documentId: "doc", filename: file.filename };
  let recovered: string | undefined;
  await value(gateway.submitEvidence({ ...input, persistFile: async (_key, _hash, upload) => recovered = await upload() }, options));
  assert.equal(recovered, "doc");
  assert.deepEqual(fake.disputeCalls, ["find", "find", "finalize"]);
});

test("Braintree SDK finds the scoped dispute, uploads multipart bytes and sends evidence before finalize", async t => {
  const replies = [
    ["GET", "disputes/claim", "<dispute><id>claim</id><merchant-account-id>test</merchant-account-id><status>open</status><transaction><id>txn</id></transaction></dispute>"],
    ["POST", "document_uploads", "<document-upload><id>doc</id></document-upload>"],
    ["POST", "disputes/claim/evidence", "<evidence><id>file</id></evidence>"],
    ["POST", "disputes/claim/evidence", "<evidence><id>text</id></evidence>"],
    ["PUT", "disputes/claim/finalize", "<dispute><status>disputed</status></dispute>"],
  ];
  const bodies: string[] = [];
  t.mock.method(https, "request", (request: https.RequestOptions, respond: (response: Readable) => void) => {
    const [method, path, xml] = replies.shift()!;
    assert.equal(request.method, method);
    assert.equal(request.path, "/merchants/test/" + path);
    return Object.assign(new EventEmitter(), {
      setTimeout() {},
      write(chunk: string | Buffer) { bodies.push(chunk.toString()); },
      end() {
        respond(Object.assign(Readable.from([Buffer.from(xml)]), { statusCode: 200, headers: { "content-type": "application/xml" } }));
      },
    });
  });
  const sdk = transport(credentials, 5000, new AbortController().signal);
  assert.equal((await sdk.dispute.find("claim")).dispute?.merchantAccountId, "test");
  const uploaded = await sdk.documentUpload.create({
    kind: "evidence_document",
    file: { field: "receipt", mimeType: "application/pdf", bytes: Buffer.from("%PDF-proof"), filename: "private.pdf" },
  });
  assert.equal(uploaded.documentUpload?.id, "doc");
  assert.equal((await sdk.dispute.addFileEvidence("claim", { documentId: "doc" })).success, true);
  assert.equal((await sdk.dispute.addTextEvidence("claim", { content: "UPS", category: "CARRIER_NAME" })).success, true);
  assert.equal((await sdk.dispute.finalize("claim")).success, true);
  assert.deepEqual(replies, []);
  assert.match(bodies[0], /filename="evidence-[a-f0-9]{64}\.pdf"[\s\S]*application\/pdf[\s\S]*%PDF-proof[\s\S]*evidence_document/);
  assert.deepEqual(JSON.parse(bodies[1]), { evidence: { document_upload_id: "doc" } });
  assert.deepEqual(JSON.parse(bodies[2]), { evidence: { comments: "UPS", category: "CARRIER_NAME" } });
});
