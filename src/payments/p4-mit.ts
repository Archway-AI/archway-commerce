import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { fakeDeps, FakeStripe } from "../checkout/test-support.ts";
import { ADMIN_TOKEN } from "../customer/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { seedKey } from "../governance/test-support.ts";
import { createApp } from "../server.ts";
import { commitDraft, editDraft, openDraft } from "../subscriptions/drafts.ts";
import { customers, discountCodes, subscriptionDiscounts, paymentSnapshots, subscriptionContracts as contracts, subscriptionCycleCharges as claims } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { claimMitCycle, dispatchMitClaim, runDueMitCycles, scanAndClaimDueMitCycles } from "../subscriptions/mit-scheduler.ts";
import { fixture } from "../subscriptions/p2c-support.ts";
import { noneTaxProvider, type TaxProviderPort } from "../tax/port.ts";

function captureWarnings(t: TestContext) {
  const warnings: Record<string, unknown>[] = [];
  t.after(setLogSink((line, level) => {
    if (level === "warn") {
      const { time, ...fields } = JSON.parse(line);
      warnings.push(fields);
    }
  }));
  return warnings;
}

test("MIT tax runs without a contract lock and a revision change invalidates the quote", async t => {
  const { admin, contract, db, orgId, now } = await fixture(t);
  let revised = false;
  const tax: TaxProviderPort = {
    ...noneTaxProvider, id: "stripe_tax",
    async calculateTax(request, options) {
      await admin.transaction(async tx => {
        const where = eq(contracts.id, contract.id);
        await tx.select().from(contracts).where(where).for("update", { noWait: true });
        await tx.update(contracts).set({ billingRevision: contract.billingRevision + 1 }).where(where);
      });
      revised = true;
      return noneTaxProvider.calculateTax(request, options);
    },
  };
  assert.equal(await claimMitCycle(db, orgId, contract.id, now, tax), null);
  assert.equal(revised, true);
  assert.equal((await admin.select().from(paymentSnapshots)).length, 0);
  assert.equal((await admin.select().from(claims)).length, 0);
});

test("MIT bounds independent quotes and sends, and a passed deadline starts no work", { timeout: 15_000 }, async t => {
  const { admin, contract, db, orgId, now, gateway, route, requests } = await fixture(t);
  await admin.insert(contracts).values([2, 3, 4].map(n => ({ ...contract, id: randomUUID(), legacyId: BigInt(1000 + n) })));
  let quotes = 0, sends = 0, maxQuotes = 0, maxSends = 0;
  const quotePair = Promise.withResolvers<void>(), sendPair = Promise.withResolvers<void>();
  const tax: TaxProviderPort = {
    ...noneTaxProvider, id: "stripe_tax",
    async calculateTax(request, options) {
      maxQuotes = Math.max(maxQuotes, ++quotes);
      if (quotes === 2) quotePair.resolve();
      await quotePair.promise;
      quotes--;
      return noneTaxProvider.calculateTax(request, options);
    },
    async commitSaleTax(request) {
      return { ok: true, value: { transactionId: request.key, taxMinor: 0n } };
    },
  };
  const pay = gateway.chargeMit;
  gateway.chargeMit = async (request, options) => {
    maxSends = Math.max(maxSends, ++sends);
    if (sends === 2) sendPair.resolve();
    await sendPair.promise;
    sends--;
    return pay(request, options);
  };
  const run = (deadline?: number) => runDueMitCycles(db, orgId, new Map([[route.merchantAccountId, gateway]]), now, tax, deadline, 2);
  await run(Date.now() - 1);
  assert.deepEqual([maxQuotes, maxSends], [0, 0]);
  await run();
  assert.deepEqual([maxQuotes, maxSends, requests.length], [2, 2, 4]);
  assert.equal((await admin.select().from(claims)).filter(row => row.claimState === "paid").length, 4);
});

test("MIT expired lease recovery isolates a failed transaction and logs only its claim", async t => {
  const { admin, contract, db, orgId, now } = await fixture(t);
  await admin.insert(contracts).values({ ...contract, id: randomUUID(), legacyId: 888n });
  assert.equal((await scanAndClaimDueMitCycles(db, orgId, now)).length, 2);
  await admin.update(claims).set({ claimState: "sent", paySentAt: now, leaseUntil: now });
  const warnings = captureWarnings(t);
  t.mock.method(db, "transaction", async () => { throw new Error("private failure"); }, { times: 1 });
  await runDueMitCycles(db, orgId, new Map(), now);
  const rows = await admin.select().from(claims);
  assert.deepEqual(rows.map(c => c.claimState).sort(), ["sent", "unknown"]);
  assert.deepEqual(warnings, [{ level: "warn", event: "mit.expired_lease.failed", orgId, claimId: rows.find(c => c.claimState === "sent")!.id }]);
});

test("MIT repeated unsent responses back off with the same key and sanitized warnings", async t => {
  const { admin, db, gateway, orgId, contract, now } = await fixture(t);
  const claim = await claimMitCycle(db, orgId, contract.id, now);
  assert.ok(claim);
  const warnings = captureWarnings(t);
  await seedKey(admin, orgId, ADMIN_TOKEN);
  const app = await createApp(db, fakeDeps(new FakeStripe()));
  const keys: string[] = [];
  gateway.chargeMit = async request => {
    keys.push(request.key);
    return { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unsent" } };
  };
  let at = now;
  for (const minutes of [5, 15, 30, 30]) {
    await dispatchMitClaim(db, gateway, orgId, claim.id, at);
    at = new Date(at.getTime() + minutes * 60_000);
    const [row] = await admin.select().from(claims);
    assert.deepEqual(row.nextAttemptAt, at);
    assert.equal(row.attemptNumber, 0);
    const response = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
      body: JSON.stringify({
        query: "query($id: ID!) { subscriptionBillingAttempt(id: $id) { ready errorCode } }",
        variables: { id: `gid://shopify/SubscriptionBillingAttempt/${claim.id}` },
      }),
    });
    const body = await response.json() as { data?: unknown; errors?: unknown };
    assert.equal(body.errors, undefined);
    assert.deepEqual(body.data, { subscriptionBillingAttempt: { ready: false, errorCode: null } });
    assert.equal(row.payErrorCode, null);
    await dispatchMitClaim(db, gateway, orgId, claim.id, new Date(at.getTime() - 1));
  }
  assert.deepEqual(keys, Array(4).fill(claim.idempotencyKey));
  assert.deepEqual(warnings, Array(3).fill({ level: "warn", event: "mit.unsent.repeated", orgId, claimId: claim.id }));
});

test("MIT leaves the claim untouched unless a full charge timeout remains", async t => {
  const { admin, db, gateway, orgId, contract, now } = await fixture(t);
  const claim = await claimMitCycle(db, orgId, contract.id, now);
  assert.ok(claim);
  assert.equal(claim.claimState, "ready");
  const charge = t.mock.method(gateway, "chargeMit");
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  await dispatchMitClaim(db, gateway, orgId, claim.id, now, undefined, Date.now() + 50);
  assert.equal(charge.mock.callCount(), 0);
  assert.deepEqual(await admin.select().from(claims), [claim]);
  await dispatchMitClaim(db, gateway, orgId, claim.id, now, undefined, Date.now() + 30_000);
  assert.equal(charge.mock.callCount(), 1);
  assert.equal(charge.mock.calls[0].arguments[1]?.timeoutMs, 30_000);
});

for (const drift of ["address", "discount", "price", "tax exemption"]) {
  test(`MIT refuses a stale tax quote after a change in ${drift} without a revision bump`, async t => {
    const { admin, db, orgId, contract, customerId, now, signup, gateway, requests } = await fixture(t);
    const where = eq(contracts.id, contract.id);
    if (drift === "discount") {
      await admin.update(discountCodes).set({ recurringCycleLimit: 1 }).where(eq(discountCodes.code, "SAVE10"));
      const draft = await withOrg(orgId, () => db.transaction(async tx => {
        const d = await openDraft(tx, orgId, contract.id, signup);
        await editDraft(tx, orgId, d.id, { op: "discount_apply", code: "SAVE10" }, signup);
        return d;
      }));
      await commitDraft(db, undefined, orgId, draft.id, randomUUID(), undefined, signup);
    }
    const [before] = await admin.select().from(contracts).where(where);
    let quotes = 0;
    const tax: TaxProviderPort = {
      ...noneTaxProvider, id: "stripe_tax",
      async calculateTax(request, options) {
        if (drift === "address") {
          const method = before.deliveryMethod!;
          await admin.update(contracts).set({ deliveryMethod: {
            ...method, address: { ...method.address!, address1: "2 Test St" },
          } }).where(where);
        } else if (drift === "price") {
          await admin.update(contracts).set({ lines: before.lines.map(line => ({ ...line, unitMinor: "2500" })) }).where(where);
        } else if (drift === "discount") {
          await admin.update(subscriptionDiscounts).set({ usageCount: 1, spentAt: now }).where(eq(subscriptionDiscounts.contractId, contract.id));
        } else {
          await admin.update(customers).set({ taxExempt: true }).where(eq(customers.id, customerId));
        }
        quotes++;
        return noneTaxProvider.calculateTax(request, options);
      },
    };
    const claim = await claimMitCycle(db, orgId, contract.id, now, tax);
    assert.equal(quotes, 1);
    assert.ok(claim);
    assert.equal(claim.billingRevision, before.billingRevision);
    assert.equal(claim.snapshotId, null);
    await dispatchMitClaim(db, gateway, orgId, claim.id, now, tax);
    assert.equal(requests.length, 0);
    assert.deepEqual(await admin.select().from(paymentSnapshots), []);
  });
}
