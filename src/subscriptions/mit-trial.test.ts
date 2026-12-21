import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { SnapshotLine } from "../checkout/start.ts";
import { withOrg } from "../db/org-scope.ts";
import { carts, checkouts, orders, paymentTransactions, subscriptionBillingAttempts } from "../db/schema.ts";
import { attachMitContract } from "./contract-create.ts";
import { dueAtSignupMinor, recurringShippingPlan, trialShippingWaived, trialSignup } from "./checkout.ts";
import { fixture } from "./p2c-support.ts";

test("MIT trials bill only one-time signup lines, start at trial end and preserve waived shipping", async t => {
  const { db, admin, orgId, contract, customerId, now, signup, route } = await fixture(t);
  const item = contract.lines[0];
  const subscription: SnapshotLine = {
    ...item, lineId: randomUUID(), requiresShipping: true, discountMinor: "0", allocations: [],
    sellingPlan: { id: item.sellingPlanId, name: item.sellingPlanName, groupName: "Monthly", trialDays: 14,
      billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1 },
  };
  const mixed = [subscription, { ...subscription, sellingPlan: undefined, lineId: randomUUID() }];
  const waived = Array.from({ length: 20 }, () => ({ ...subscription, lineId: randomUUID() }));
  assert.equal(trialShippingWaived(waived), true);
  assert.deepEqual(trialSignup(mixed, 500n, !!recurringShippingPlan(mixed))?.lines.map(l => l.discountMinor), ["2000", "0"]);
  for (const [i, lines, subtotalMinor, totalMinor] of [[1, waived, 40000n, 0n], [2, mixed, 4000n, 2000n]] as const) {
    assert.equal(dueAtSignupMinor({ lines, shippingMinor: 500n, discountMinor: 0n }), totalMinor);
    const id = randomUUID(), cartId = randomUUID(), checkoutId = randomUUID();
    const common = { orgId, currency: "CAD", paymentProvider: route.paymentProvider, providerAccountId: route.accountId,
      merchantAccountId: route.merchantAccountId, subtotalMinor, providerSessionId: randomUUID(), totalMinor };
    await admin.insert(carts).values({ orgId, id: cartId, currency: "CAD", token: randomUUID(), keySha256: randomUUID(), status: "completed" });
    await admin.insert(checkouts).values({ ...common, id: checkoutId, cartId, cartVersion: 0, mode: "subscription", status: "completed",
      billingEngine: "archway_mit", shippingMinor: 500n, taxMinor: 0n, totalMinor: i === 1 ? 40500n : 4500n, lines, expiresAt: now });
    await admin.insert(orders).values({ ...common, id, legacyId: BigInt(i), number: i, checkoutId, customerId, placedAt: signup,
      providerAmountTotalMinor: totalMinor, capturedMinor: totalMinor, financialStatus: "paid", discountMinor: i === 1 ? 40000n : 2000n });
    const attach = () => withOrg(orgId, () => db.transaction(tx => attachMitContract(tx, orgId, id, contract.customerPaymentMethodId!, signup)));
    const row = await attach();
    assert.equal((await attach()).id, row.id);
    assert.equal(row.cyclesBilled, 0);
    assert.equal(row.nextBillingAt?.getTime(), now.getTime());
    assert.equal(row.deliveryPriceMinor, i === 1 ? 0n : 500n);
    assert.equal(row.lines.length, i === 1 ? 20 : 1);
    assert.equal(row.stripeSubscriptionId, null);
    assert.deepEqual(await admin.select().from(subscriptionBillingAttempts), []);
    assert.deepEqual(await admin.select().from(paymentTransactions), []);
  }
});
