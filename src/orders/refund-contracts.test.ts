import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import { orders, customers, shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

let fixture: Awaited<ReturnType<typeof testDatabase>>;
let db: typeof fixture.db;
const restoreLog = setLogSink(() => {});
let app: Awaited<ReturnType<typeof createApp>>;
let shop: Awaited<ReturnType<typeof seedShop>>;
let key: string;
let staffKey: string;
const stripe = new FakeStripe();

before(async () => {
  fixture = await testDatabase("review");
  db = fixture.db;
  shop = await seedShop(db);
  app = await createApp(db, fakeDeps(stripe), {
    admin: adminDepsFromEnv({}), email: emailDepsFromEnv({}), outbox: outboxDepsFromEnv({}),
  });
  staffKey = (await createKey(db, { kind: "person", role: "staff", orgId: shop.orgId, display: "Staff" })).key;
  key = (await createKey(db, { kind: "person", role: "owner", orgId: shop.orgId, display: "Review" })).key;
});
after(async () => { restoreLog(); if (fixture) await fixture.drop(); });

async function admin(method: string, path: string, body?: unknown, credential = key) {
  const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
    method, headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test("a DUN seven-day trial is a supported plan field on the combined contract", async () => {
  const reply = await admin("POST", "/selling-plan-groups", {
    name: "Trial", options: ["Delivery"], variantIds: [shop.A.id],
    plans: [{ name: "Weekly", options: ["1w"], billing: { interval: "WEEK", intervalCount: 1 }, trialDays: 7 }],
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.body.userErrors));
});

test("a typo in a draft discount must be refused", async () => {
  const reply = await admin("POST", "/draft-orders", {
    lines: [{ title: "Example", priceMinor: 1000, quantity: 1 }], discuntMinor: 100,
  });
  assert.equal(reply.status, 400, `draft total ${reply.body.totals?.totalMinor ?? reply.body.draftOrder?.totals?.totalMinor}`);
  assert.deepEqual(reply.body.userErrors[0].field, ["discuntMinor"]);
});

test("an ops configuration error preserves 503 and supplies userErrors", async () => {
  const res = await app.request("/internal/ops/health");
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.ok(Array.isArray(body.userErrors), JSON.stringify(body));
});

test("an unknown admin route preserves 404 and supplies userErrors", async () => {
  const reply = await admin("GET", "/pre10-unknown-route");
  assert.equal(reply.status, 404);
  assert.ok(Array.isArray(reply.body.userErrors), JSON.stringify(reply.body));
});

const transaction = { orderId: "gid://shopify/Order/99999", kind: "REFUND", gateway: "stripe", amount: "1.00" };
// The non-existent order must reach lookup (404). A syntax-level rejection is a separate contract failure.
for (const [name, body] of [
  ["RefundInput.orderId", { orderId: transaction.orderId, transactions: [transaction] }],
  ["OrderTransactionInput.orderId", { transactions: [transaction] }],
  ["RefundLineItemInput.lineItemId", { refundLineItems: [{ lineItemId: `gid://shopify/LineItem/${randomUUID()}`, quantity: 1 }] }],
  ["RefundLineItemInput.locationId", { refundLineItems: [{ lineItemId: randomUUID(), quantity: 1, restockType: "RETURN", locationId: "gid://shopify/Location/42" }] }],
] as const) {
  test(`Shopify ${name} parses before order lookup`, async () => {
    const reply = await admin("POST", "/orders/99999/refunds", body);
    assert.equal(reply.status, 404, JSON.stringify(reply.body.userErrors));
  });
}

test("standalone governance uses each shop's currency when the amount-only caller omits currency", async () => {
  const gov = standaloneGovernance(db);
  const actor = { kind: "agent", id: "review-agent", role: "agent", display: "Reviewer", orgId: shop.orgId } as const;
  for (const [currency, threshold] of [["JPY", 50], ["GBP", 5000]] as const) {
    await db.update(shops).set({ currency }).where(eq(shops.orgId, shop.orgId));
    const small = await gov.preview("cm.payment.refund", { amountMinor: threshold - 1 }, actor);
    const large = await gov.preview("cm.payment.refund", { amountMinor: threshold }, actor);
    assert.deepEqual([small.decision, small.level, large.decision, large.level], ["allow", 2, "needs_approval", 1]);
  }
});

test("a staff refund follows the order currency at the threshold over HTTP", async () => {
  const customerId = randomUUID();
  const email = "review@example.test";
  await db.insert(customers).values({ orgId: shop.orgId, id: customerId, legacyId: 9000n, email });
  let number = 9000;
  for (const [currency, threshold] of [["JPY", 50], ["GBP", 5000]] as const) {
    number++;
    const id = randomUUID();
    const total = BigInt(3 * threshold);
    const paymentIntent = `pi_test_${id}`;
    await db.insert(orders).values({
      orgId: shop.orgId, id, customerId, legacyId: BigInt(number), number, email, currency,
      subtotalMinor: total, totalMinor: total, capturedMinor: total, stripeAmountTotalMinor: total,
      financialStatus: "paid", stripeCheckoutSessionId: `cs_test_${id}`, stripePaymentIntentId: paymentIntent, placedAt: new Date(),
    });
    const path = `/orders/${number}/refunds`;
    const paid = await admin("POST", path, { amountMinor: threshold - 1, reason: "Price adjustment" }, staffKey);
    const pending = await admin("POST", path, { amountMinor: threshold, reason: "Price adjustment" }, staffKey);
    assert.deepEqual([paid.status, pending.status, pending.body.level], [201, 202, 1]);
    assert.equal(stripe.refundCalls.filter(call => call.params.payment_intent === paymentIntent).length, 1);
  }
});
