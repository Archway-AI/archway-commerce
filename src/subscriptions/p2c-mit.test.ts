import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import * as cm from "../db/schema.ts";
import { withOrg } from "../db/org-scope.ts";
import { setLogSink } from "../ops/log.ts";
import { billCycle } from "./cycle-charges.ts";
import { fixture, success } from "./p2c-support.ts";
import { mitChallengeToken, runDueMitCycles, claimMitCycle, scanAndClaimDueMitCycles, dispatchMitClaim, settlePaidMitClaim, reconcileUnknownMitClaim, completeMitChallengeRecovery } from "./mit-scheduler.ts";
import { expireContract, setNextBillingDate, unskipContract } from "./contracts.ts";
import { commitDraft, editDraft, openDraft } from "./drafts.ts";
import { applyInvoicePaid } from "./webhooks.ts";
import { registerBillingRoute } from "./test-support.ts";
import { revokePaymentConsent } from "./mit-consent.ts";

for (const fault of ["missing exchange rate", "unreadable vault", "vault failure after preparation"] as const) test(`first contract with ${fault} does not block the next renewal`, async t => {
  const { admin, db, orgId, contract, now, save, gateway, requests, route } = await fixture(t);
  const id = randomUUID();
  const method = await save("first");
  await admin.insert(cm.subscriptionContracts).values({
    ...contract, id, legacyId: 888n, nextBillingAt: new Date(now.getTime() - 60_000),
    customerPaymentMethodId: method.id, providerPaymentMethodId: method.providerPaymentMethodId,
    currency: fault === "missing exchange rate" ? "EUR" : contract.currency,
  });
  if (fault === "vault failure after preparation") assert.ok((await claimMitCycle(db, orgId, id, now))?.snapshotId);
  if (fault !== "missing exchange rate") {
    await admin.update(cm.customerPaymentMethods).set({ providerMandateRef: "broken:reference" }).where(eq(cm.customerPaymentMethods.id, method.id));
  }
  const warnings: Record<string, unknown>[] = [];
  t.after(setLogSink((line, level) => { if (level === "warn") warnings.push(JSON.parse(line)); }));
  await runDueMitCycles(db, orgId, new Map([[route.merchantAccountId, gateway]]), now);
  assert.deepEqual(requests.map(r => r.vault.methodId), ["original"]);
  const claims = await admin.select().from(cm.subscriptionCycleCharges);
  const healthy = claims.find(row => row.contractId === contract.id);
  assert.ok(healthy);
  assert.equal(healthy.claimState, "paid");
  assert.deepEqual((await admin.select().from(cm.orders)).map(row => row.mitClaimId), [healthy.id]);
  assert.equal((await admin.select().from(cm.subscriptionContracts).where(eq(cm.subscriptionContracts.id, id)))[0].cyclesBilled, 0);
  if (fault === "missing exchange rate") {
    assert.equal(claims.find(row => row.contractId === id)?.snapshotId, null);
  } else if (fault === "vault failure after preparation") {
    assert.equal(claims.find(row => row.contractId === id)?.claimState, "ready");
    assert.ok(warnings.some(row => row.event === "subscription.mit_dispatch_failed"));
  } else {
    const { time, ...warning } = warnings.find(row => row.event === "mit.claim.skipped")!;
    assert.deepEqual(warning, { level: "warn", event: "mit.claim.skipped", orgId, contractId: id, reason: "prepare_failed" });
  }
});

test("two workers, manual billing, webhook and charge response settle one cycle under forced RLS", async t => {
  const { db, admin, orgId, contract, now, gateway, requests, route } = await fixture(t);
  const scan = () => scanAndClaimDueMitCycles(db, orgId, now);
  const [claim] = (await Promise.all([scan(), scan()])).flat();
  assert.ok(claim?.snapshotId);
  const other = randomUUID();
  await withOrg(other, async () => {
    for (const table of [cm.paymentConsents, cm.paymentSnapshots, cm.subscriptionCycleCharges]) assert.equal((await db.select().from(table)).length, 0);
  });
  const worker = () => runDueMitCycles(db, orgId, new Map([[route.merchantAccountId, gateway]]), now);
  let manual: Awaited<ReturnType<typeof billCycle>> | undefined;
  gateway.chargeMit = async (request, options) => {
    requests.push(request);
    assert.equal(options.retries, 0);
    assert.equal(request.attemptNumber, 0);
    assert.equal(request.vault.methodId, "original");
    const payment = success(request);
    [, manual] = await Promise.all([
      settlePaidMitClaim(db, orgId, claim.id, request.claimFence, route, payment, now),
      billCycle(db, undefined, orgId, { contractId: contract.id, idempotencyKey: "manual", originTime: null, selector: { index: 0 } }, now, gateway),
    ]);
    return { ok: true, value: payment };
  };
  await Promise.all([worker(), worker()]);
  assert.deepEqual(manual, { claimId: claim.id });
  assert.equal(requests.length, 1);
  const orders = await admin.select().from(cm.orders);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].mitClaimId, claim.id);
  assert.equal(orders[0].stripeCheckoutSessionId, null);
  assert.equal(orders[0].stripeAmountTotalMinor, null);
  assert.deepEqual((await admin.select().from(cm.paymentTransactions)).map(row => row.kind), ["sale"]);
  assert.deepEqual((await admin.select().from(cm.checkouts)).map(row => row.mode), ["recurring"]);
  const events = await admin.select().from(cm.outbox);
  for (const topic of ["subscription_billing_attempts/success", "orders/create", "orders/paid"]) {
    assert.equal(events.filter(e => e.topic === topic).length, 1);
  }
  const attempts = await admin.select().from(cm.subscriptionBillingAttempts);
  assert.deepEqual(attempts.map(a => [a.status, a.stripeInvoiceId, a.eventId]), [["success", null, `mit:adyen:${claim.id}:0:success`]]);
  assert.equal((await admin.select().from(cm.subscriptionContracts))[0].cyclesBilled, 1);
});

async function ready(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t);
  const { db, orgId, now, contract, admin, gateway } = f;
  const claim = await claimMitCycle(db, orgId, contract.id, now);
  assert.ok(claim?.snapshotId);
  const read = async () => (await admin.select().from(cm.subscriptionCycleCharges))[0];
  const send = (at = now) => dispatchMitClaim(db, gateway, orgId, claim.id, at);
  const topics = async () => (await admin.select().from(cm.outbox)).map(e => e.topic);
  return { ...f, claim, read, send, topics };
}

test("different payment on a paid claim persists one refund warning before returning 409", async t => {
  const { admin, db, orgId, contract, claim, send, requests, now, route } = await ready(t);
  await send();
  await admin.update(cm.orders).set({ attentionReason: "Stock review" });
  const errors: Record<string, unknown>[] = [];
  t.after(setLogSink((line, level) => { if (level === "error") errors.push(JSON.parse(line)); }));
  const payment = success(requests[0]);
  const settle = (paymentId: string) => settlePaidMitClaim(db, orgId, claim.id, requests[0].claimFence, route, { ...payment, paymentId }, now);
  await settle(payment.paymentId!);
  assert.equal(errors.length, 0);
  await assert.rejects(settle("extra"), { status: 409 });
  await assert.rejects(settle("extra"), { status: 409 });
  assert.ok(errors.some(e => e.event === "mit.duplicate_payment_detected" && e.orgId === orgId && e.contractId === contract.id && e.claimId === claim.id));
  assert.deepEqual((await admin.select().from(cm.orders)).map(o => o.attentionReason),
    [`Stock review; Duplicate MIT payment detected for claim ${claim.id}: review and refund extra charge`]);
  assert.equal((await admin.select().from(cm.paymentTransactions)).length, 1);
});

test("definitively unsent requests preserve the dunning budget and retry the same key", async t => {
  const { admin, gateway, now, requests, read, send, topics } = await ready(t);
  const pay = gateway.chargeMit;
  for (const [attempt, day] of [0, 1, 3, 7].entries()) {
    const at = new Date(now.getTime() + day * 86_400_000);
    gateway.chargeMit = async request => {
      requests.push(request);
      return { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unsent" } };
    };
    await send(at);
    const row = await read();
    assert.equal(row.claimState, "retry_due");
    assert.equal(row.attemptNumber, attempt);
    assert.equal(row.leaseUntil, null);
    assert.equal(row.paySentAt, null);
    const retryAt = new Date(at.getTime() + 300_000);
    assert.deepEqual(row.nextAttemptAt, retryAt);
    assert.equal((await topics()).filter(s => s === "subscription_billing_attempts/failure").length, attempt);
    assert.equal((await admin.select().from(cm.subscriptionContracts))[0].status, "active");
    await send(new Date(retryAt.getTime() - 1));
    gateway.chargeMit = attempt === 3 ? pay : async request => {
      requests.push(request);
      return { ok: false, error: { kind: "decline", code: "funds", final: false } };
    };
    await send(retryAt);
    assert.equal(requests.length, (attempt + 1) * 2);
    assert.equal(requests.at(-1)!.key, requests.at(-2)!.key);
  }
  assert.equal((await read()).claimState, "paid");
});

test("unsent lease may be reclaimed, but stale settlement cannot overwrite its fence", async t => {
  const { admin, now, send, read, requests, db, route, orgId, claim } = await ready(t);
  await admin.update(cm.subscriptionCycleCharges).set({ claimState: "claimed", claimFence: 5, leaseUntil: now });
  await send();
  assert.equal((await read()).claimFence, 6);
  assert.equal((await read()).claimState, "paid");
  await assert.rejects(settlePaidMitClaim(db, orgId, claim.id, 5, route, success(requests[0]), now));
  assert.equal(requests.length, 1);
});

test("expired sent lease requires definitive evidence before another key can be used", async t => {
  const { db, orgId, gateway, admin, claim, now, send, read, requests, change } = await ready(t);
  await admin.update(cm.subscriptionCycleCharges).set({ claimState: "sent", paySentAt: now, claimFence: 1, leaseUntil: now });
  await assert.rejects(change("pause"), { status: 409 });
  await send();
  await send();
  assert.equal((await read()).claimState, "unknown");
  assert.equal(requests.length, 0);
  await assert.rejects(change("skip"), { status: 409 });
  const draft = await withOrg(orgId, () => db.transaction(tx => openDraft(tx, orgId, claim.contractId, now)));
  await assert.rejects(commitDraft(db, undefined, orgId, draft.id, randomUUID(), undefined, now), { status: 409 });
  const decide = (evidence: string) => reconcileUnknownMitClaim(db, gateway, orgId, claim.id,
    { kind: "definitive_non_charge", fence: 1, operator: "test", evidence }, now);
  await assert.rejects(decide(""));
  await decide("processor confirmed void");
  await assert.rejects(decide("stale decision"));
  await send();
  assert.equal((await read()).claimFence, 2);
  assert.equal(requests[0].key, hash(claim.idempotencyKey + ":1"));
  assert.equal((await read()).claimState, "paid");
});

test("lost response blocks retry and cancellation still allows verified settlement", async t => {
  const { db, orgId, gateway, admin, claim, now, send, read, requests, change } = await ready(t);
  gateway.chargeMit = async request => { requests.push(request); throw new Error("lost"); };
  await send();
  await send();
  assert.equal((await read()).claimState, "unknown");
  await change("cancel", now);
  const settle = () => reconcileUnknownMitClaim(db, gateway, orgId, claim.id,
    { kind: "paid", fence: 1, operator: "test", evidence: "processor receipt", payment: success(requests[0]) }, now);
  await Promise.all([settle(), settle()]);
  assert.equal((await read()).claimState, "paid");
  assert.equal((await admin.select().from(cm.subscriptionContracts))[0].status, "cancelled");
  assert.equal(requests.length, 1);
  assert.equal((await admin.select().from(cm.orders)).length, 1);
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
for (const final of [false, true]) test(final ? "hard decline stops immediately" : "soft declines use due days 1, 3, 7 with distinct keys", async t => {
  const { admin, orgId, contract, now, gateway, requests, read, send, topics } = await ready(t);
  gateway.chargeMit = async request => { requests.push(request); return { ok: false, error: { kind: "decline", code: "funds", final } }; };
  const root = hash(`mit:${orgId}:${contract.id}:0`);
  await send();
  assert.equal(requests[0].key, root);
  if (!final) for (const [i, day] of [1, 3, 7].entries()) {
    const date = new Date(now.getTime() + day * 86400000);
    assert.deepEqual((await read()).nextAttemptAt, date);
    await send(new Date(date.getTime() - 1));
    assert.equal(requests.length, i + 1);
    await send(date);
    assert.equal(requests[i + 1].key, hash(root + ":" + (i + 1)));
  }
  assert.equal((await read()).claimState, "failed");
  assert.equal((await admin.select().from(cm.subscriptionContracts))[0].status, "failed");
  assert.equal((await admin.select().from(cm.subscriptionCycleChargeAttempts)).length, final ? 0 : 3);
  assert.equal((await topics()).filter(s => s === "subscription_billing_attempts/failure").length, final ? 1 : 4);
  assert.ok((await topics()).includes("subscription_contracts/fail"));
});

test("authentication suspends retries until a single-use, customer-bound recovery replaces the card", async t => {
  const { db, orgId, admin, customerId, now, gateway, requests, read, send, save, topics } = await ready(t);
  const pay = gateway.chargeMit;
  gateway.chargeMit = async () => ({ ok: false, error: { kind: "decline", code: "authentication", final: true } });
  const challenge = await send();
  assert.ok(challenge);
  gateway.chargeMit = pay;
  await send();
  assert.equal(requests.length, 0);
  assert.equal((await read()).claimState, "challenged");
  assert.ok((await topics()).includes("subscription_billing_attempts/challenged"));
  const { id } = await read();
  assert.equal(await mitChallengeToken(db, orgId, id, customerId, now), challenge.token);
  await assert.rejects(mitChallengeToken(db, orgId, id, randomUUID(), now));
  const replacement = await save("replacement", now);
  const recover = (customer = customerId, at = now) => completeMitChallengeRecovery(db, orgId, challenge.token, customer,
    { kind: "replacement", methodId: replacement.id, definitiveNonCharge: true }, at);
  await assert.rejects(recover(randomUUID()));
  await assert.rejects(recover(customerId, new Date(now.getTime() + 900_000)));
  await recover();
  await assert.rejects(recover());
  await send();
  assert.equal(requests[0].vault.methodId, "replacement");
  assert.equal((await read()).claimState, "paid");
  assert.deepEqual((await admin.select().from(cm.subscriptionBillingAttempts)).map(a => a.status).sort(), ["challenged", "failure", "success"]);
});

test("engine isolation and revoked consent stop cross-engine billing", async t => {
  const { admin, contract, db, orgId, now, gateway, consent, requests, send } = await ready(t);
  const stripe = await registerBillingRoute(admin, orgId);
  const id = randomUUID();
  await admin.insert(cm.subscriptionContracts).values({ ...contract, ...stripe, id, legacyId: 888n, billingEngine: "stripe_billing",
    stripeSubscriptionId: "sub_test", stripeCustomerId: "cus_test", customerPaymentMethodId: null, providerPaymentMethodId: null });
  assert.equal(await claimMitCycle(db, orgId, id, now), null);
  assert.deepEqual((await scanAndClaimDueMitCycles(db, orgId, now)).map(c => c.contractId), [contract.id]);
  await assert.rejects(billCycle(db, undefined, orgId, { contractId: id, idempotencyKey: "test", originTime: null, selector: null }, now, gateway), { status: 503 });
  await assert.rejects(admin.transaction(tx => applyInvoicePaid(tx, { orgId, eventId: "invoice", now },
    { id: "in_test", subscription: contract.id, metadata: { org_id: orgId } })), /no contract/);
  await withOrg(orgId, () => db.transaction(tx => revokePaymentConsent(tx, orgId, consent.id, now)));
  await assert.rejects(send());
  assert.equal(requests.length, 0);
});

test("local lifecycle, uncharged skip, date edit, limited draft discount and expiration", async t => {
  const { admin, contract, db, orgId, now, signup, gateway, change } = await fixture(t);
  const contractId = contract.id;
  assert.equal(contract.stripeSubscriptionId, null);
  assert.equal((await scanAndClaimDueMitCycles(db, orgId, signup)).length, 0);
  await change("pause");
  assert.equal((await scanAndClaimDueMitCycles(db, orgId, now)).length, 0);
  await change("resume");
  await change("skip");
  assert.equal((await scanAndClaimDueMitCycles(db, orgId, now)).length, 0);
  await unskipContract(db, undefined, orgId, { contractId, skippedAt: now.toISOString(), requestId: randomUUID() }, signup);
  const at = new Date("2027-03-16T12:00:00Z");
  await setNextBillingDate(db, undefined, orgId, { contractId, date: at.toISOString(), requestId: randomUUID() }, signup);
  await admin.update(cm.discountCodes).set({ recurringCycleLimit: 1 }).where(eq(cm.discountCodes.code, "SAVE10"));
  const draft = await withOrg(orgId, () => db.transaction(async tx => {
    const d = await openDraft(tx, orgId, contractId, signup);
    await editDraft(tx, orgId, d.id, { op: "line_update", lineId: d.lines[0].lineId, line: { quantity: 2 } }, signup);
    await editDraft(tx, orgId, d.id, { op: "discount_apply", code: "SAVE10" }, signup);
    return d;
  }));
  const edited = await commitDraft(db, undefined, orgId, draft.id, randomUUID(), undefined, signup);
  assert.ok(edited.billingRevision > contract.billingRevision);
  await billCycle(db, undefined, orgId, { contractId, idempotencyKey: "manual", originTime: null, selector: { index: 0 } }, at, gateway);
  const [discount] = await admin.select().from(cm.subscriptionDiscounts);
  assert.equal(discount.usageCount, 1);
  assert.equal(discount.stripeCouponId, null);
  await expireContract(db, orgId, contractId, at);
  const topics = (await admin.select().from(cm.outbox)).map(e => e.topic);
  for (const topic of ["subscription_contracts/expire", "subscription_billing_cycles/skip", "subscription_billing_cycles/unskip",
    "subscription_contracts/pause", "subscription_contracts/activate", "orders/create", "orders/paid"]) assert.ok(topics.includes(topic), topic);
});

test("an expired challenge can be reissued and consumed once without a second charge", async t => {
  const { db, orgId, customerId, gateway, requests, route, now, send, read } = await ready(t);
  gateway.chargeMit = async request => {
    requests.push(request);
    return { ok: true, value: { ...success(request), state: "action" } };
  };
  const challenge = await send();
  assert.ok(challenge);
  const later = new Date(now.getTime() + 16 * 60_000);
  const fresh = await mitChallengeToken(db, orgId, (await read()).id, customerId, later);
  assert.equal(Number(fresh.split(".")[1]), later.getTime() + 15 * 60_000);
  const recover = (token = fresh) => completeMitChallengeRecovery(db, orgId, token, customerId,
    { kind: "paid", payment: success(requests[0]), route }, later);
  await assert.rejects(recover(challenge.token), { status: 409 });
  const results = await Promise.allSettled([recover(), recover()]);
  assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal((await read()).claimState, "paid");
  assert.equal(requests.length, 1);
});

test("ambiguous provider replies and processing stay blocked, including manual retry", async t => {
  const { db, orgId, gateway, requests, contract, now, send, read } = await ready(t);
  gateway.chargeMit = async request => {
    requests.push(request);
    return { ok: true, value: { ...success(request), state: "processing" } };
  };
  await send();
  await billCycle(db, undefined, orgId, { contractId: contract.id, idempotencyKey: "manual", originTime: null, selector: null }, now, gateway);
  const claim = await read();
  assert.equal(claim.claimState, "unknown");
  assert.deepEqual(claim.payUnansweredAt, now);
  assert.equal(claim.nextAttemptAt, null);
  assert.equal(requests.length, 1);
});

test("a stale provider callback cannot settle the new attempt while it is in flight", async t => {
  const { db, orgId, gateway, requests, contract, now, send, read, route, claim } = await ready(t);
  const later = new Date(now.getTime() + 86_400_000);
  gateway.chargeMit = async request => {
    requests.push(request);
    if (!request.attemptNumber) return { ok: false, error: { kind: "decline", final: false, code: "funds" } };
    await assert.rejects(settlePaidMitClaim(db, orgId, claim.id, requests[0].claimFence, route, success(requests[0]), later));
    assert.equal((await read()).claimState, "sent");
    return { ok: true, value: success(request) };
  };
  await send();
  await send(later);
  const settled = await read();
  assert.equal(settled.contractId, contract.id);
  assert.equal(settled.claimState, "paid");
  assert.equal(settled.providerPaymentId, success(requests[1]).paymentId);
  assert.deepEqual(requests.map(r => [r.claimFence, r.attemptNumber]), [[1, 0], [2, 1]]);
});
