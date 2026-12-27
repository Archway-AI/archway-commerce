import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { govRequests, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { refusesSubscriptionActor, requireSubscriptionRunner } from "../governance/person-only.ts";
import { setLogSink } from "../ops/log.ts";
import { unskipContract } from "../subscriptions/contracts.ts";
import { GROUP_BODY, deliver, gqlTime, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import { newClient, query, signIn } from "./test-support.ts";

test("customers can restore only their own most recent skipped cycle through the governed account API", async (t) => {
  t.after(setLogSink(() => {}));
  const w = await world("cust_cycles", { flatShippingMinor: 0n });
  t.after(() => w.t.drop());
  const { db } = w.t;
  const email = "cycle@example.com";
  assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  const [plan] = await db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
  const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], email);
  const started = await startCheckout(w, cart);
  assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email }))).status, 200);
  assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
  const contract = async () => (await db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const before = await contract();
  const contractId = `gid://shopify/SubscriptionContract/${before.legacyId}`;
  const me = (await w.signIn(email)).tokens.access_token;
  const other = (await w.signIn("other@example.com")).tokens.access_token;
  const second = await seedShop(db);
  const otherShop = (await signIn(w.c, await newClient(db, second.orgId), email)).tokens.access_token;
  const change = async (op: "Skip" | "Unskip", selector: { index?: number; date?: string }, token = me) => {
    const res = await query(w.c, token, `mutation($input: SubscriptionBillingCycleInput!) {
      change: subscriptionBillingCycle${op}(billingCycleInput: $input) {
        billingCycle { cycleIndex skipped billingAttemptExpectedDate } userErrors { code field message }
      }
    }`, { input: { contractId, selector } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.errors, undefined);
    return res.json.data.change;
  };
  const delivery = await query(w.c, me, `query($id: ID!) {
    customer { subscriptionContract(id: $id) { deliveryMethod { ... on SubscriptionDeliveryMethodShipping { address { address1 city countryCode } } } } }
  }`, { id: contractId });
  assert.deepEqual(delivery.json.data.customer.subscriptionContract.deliveryMethod.address, { address1: "1 Main St", city: "Toronto", countryCode: "CA" });
  const index = before.cyclesBilled;
  const first = before.nextBillingAt!;
  assert.deepEqual((await change("Skip", { index })).userErrors, []);
  assert.deepEqual((await change("Skip", { index: index + 1 })).userErrors, []);
  const calls = w.stripe.subscriptionCalls.length;
  for (const token of [other, otherShop]) {
    const denied = await change("Unskip", { index: index + 1 }, token);
    assert.equal(denied.billingCycle, null);
    assert.equal(denied.userErrors[0].code, "INVALID");
    assert.deepEqual(denied.userErrors[0].field, ["billingCycleInput", "contractId"]);
  }
  for (const selector of [{}, { index }, { index: index + 2 }, { date: "invalid" }, { date: gqlTime(first), index: index + 1 }]) {
    assert.equal((await change("Unskip", selector)).userErrors[0].code, "INVALID");
  }
  const secondSkip = (await contract()).skippedDates.at(-1)!;
  await assert.rejects(unskipContract(db, w.stripe, w.shop.orgId, {
    contractId: before.id, customerId: randomUUID(), skippedAt: secondSkip.toISOString(), requestId: randomUUID(),
  }), /Subscription contract not found/);
  assert.equal(w.stripe.subscriptionCalls.length, calls);

  const restored = await change("Unskip", { index: index + 1 });
  assert.deepEqual(restored.userErrors, []);
  assert.deepEqual(restored.billingCycle, { cycleIndex: index + 1, skipped: false, billingAttemptExpectedDate: gqlTime(secondSkip) });
  assert.deepEqual((await contract()).skippedDates, [first]);
  assert.equal((await change("Unskip", { index: index + 1 })).userErrors[0].code, "INVALID");
  const last = await change("Unskip", { date: gqlTime(new Date(first.getTime() + 3600_000)) });
  assert.deepEqual(last.billingCycle, { cycleIndex: index, skipped: false, billingAttemptExpectedDate: gqlTime(first) });
  assert.deepEqual((await contract()).nextBillingAt, first);
  assert.deepEqual((await contract()).skippedDates, []);
  assert.equal(w.stripe.subscriptionCalls.length, calls + 2);
  assert.deepEqual(w.stripe.subscriptionCalls.at(-1)?.params, { pause_collection: "" });
  const requests = await db.select().from(govRequests).where(eq(govRequests.action, "cm.subscription.unskip"));
  assert.deepEqual(requests.map((r) => r.status), ["executed", "executed"]);
  assert.equal((requests[0].requester as { id: string }).id, `customer:${before.customerId}`);
});

test("the customer unskip path does not authorize operator keys, other admin actions or another requester's work", () => {
  const id = `customer:${randomUUID()}`;
  const customer = { kind: "agent", role: "agent", id, onBehalfOf: id, display: "Customer", orgId: randomUUID() } as const;
  const action = "cm.subscription.unskip";
  assert.ok(refusesSubscriptionActor(action, { ...customer, id: randomUUID() }));
  assert.ok(refusesSubscriptionActor(action, { ...customer, onBehalfOf: randomUUID() }));
  assert.ok(refusesSubscriptionActor("cm.subscription.draft_edit", customer));
  assert.throws(() => requireSubscriptionRunner(action, customer, { ...customer, id: randomUUID() }), /Only a person/);
});
