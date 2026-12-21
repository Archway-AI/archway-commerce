import assert from "node:assert/strict";
import { test } from "node:test";
import { beginCheckout, deliver, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";

/** A shop with the loyalty module, an owner key, and helpers to pay, refund, cancel and drain module deliveries. */
async function harness() {
  const t = await testDatabase("modpol");
  const shop = await seedShop(t.db);
  const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" });
  const cronSecret = "mod-cron-local-test-only";
  const stripe = new FakeStripe();
  const ops = opsDepsFromEnv({ CRON_SECRET: cronSecret }, t.db);
  const app = await createApp(t.db, { ...fakeDeps(stripe), paymentsShop: shop.orgId }, ops);
  const admin = (path: string, body?: unknown, idempotencyKey?: string) =>
    app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const drain = async () => (await app.request("/internal/cron/deliver-modules", { headers: { authorization: `Bearer ${cronSecret}` } })).json();
  let n = 0;
  /** Pays one order for a customer of its own and returns what the tests need to find it again. */
  async function pay(email: string) {
    n++;
    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], email);
    const total = Number(checkout.totalMinor);
    const paymentIntent = `pi_pol_${n}`;
    const paid = stripeEvent("checkout.session.completed", sessionObject({ orgId: shop.orgId, checkoutId: checkout.id, sessionId, amountTotal: total, email, paymentIntent }));
    assert.equal((await deliver(app, shop.orgId, paid)).status, 200);
    const { rows: [sale] } = await t.pool.query<{ customer: string; number: number }>(`
      select 'gid://shopify/Customer/' || c.legacy_id as customer, o.number
      from base.cm__orders o join base.cm__customers c on c.org_id = o.org_id and c.id = o.customer_id
      where o.org_id = $1 and o.checkout_id = $2`, [shop.orgId, checkout.id]);
    return { ...sale, total, paymentIntent, charge: `ch_pol_${n}` };
  }
  async function refundFully(order: { total: number; paymentIntent: string; charge: string }) {
    stripe.refundsByCharge.set(order.charge, [{ id: `re_${order.charge}`, amount: order.total, created: 1_800_000_100 }]);
    const event = stripeEvent("charge.refunded", { id: order.charge, object: "charge", amount_refunded: order.total, currency: "cad", payment_intent: order.paymentIntent, metadata: { org_id: shop.orgId } });
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
  }
  const balance = async (customer: string) => {
    const response = await admin(`/modules/loyalty/balance?customerId=${encodeURIComponent(customer)}`);
    assert.equal(response.status, 200);
    return (await response.json()).points as number;
  };
  return { t, shop, app, admin, drain, pay, refundFully, balance, stripe, async close() { await settleBackgroundEmails(); await t.drop(); } };
}

test("a fully refunded order ends with no points whether the refund lands before or after the award", async () => {
  const h = await harness();
  try {
    const early = await h.pay("early@example.com");
    const late = await h.pay("late@example.com");
    await h.refundFully(early);
    await h.drain();
    assert.equal(await h.balance(early.customer), 0, "refund before delivery");
    assert.equal(await h.balance(late.customer), 10, "the late order was paid and awarded in the same drain");
    await h.refundFully(late);
    await h.drain();
    assert.equal(await h.balance(late.customer), 0, "refund after delivery reverses the award");
    assert.equal((await h.drain()).examined, 0);
  } finally {
    await h.close();
  }
});

test("a cancelled order ends with no points whether the cancel lands before or after the award", async () => {
  const h = await harness();
  try {
    const early = await h.pay("early@example.com");
    const late = await h.pay("late@example.com");
    const cancel = async (order: { number: number }) => {
      const response = await h.admin(`/orders/${order.number}/cancel`, { reason: "other", restock: true, by: "test" });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await cancel(early);
    await h.drain();
    assert.equal(await h.balance(early.customer), 0, "cancel before delivery");
    await h.drain();
    assert.equal(await h.balance(late.customer), 10);
    await cancel(late);
    await h.drain();
    assert.equal(await h.balance(late.customer), 0, "cancel after delivery reverses the award");
  } finally {
    await h.close();
  }
});

test("an undeclared field is refused before anything is stored", async () => {
  const h = await harness();
  try {
    const order = await h.pay("fields@example.com");
    await h.drain();
    const refused = await h.admin("/modules/loyalty/redeem", { customerId: order.customer, points: 1, apiToken: "sk_live_must_not_be_kept", note: "ada@example.com" });
    assert.equal(refused.status, 400);
    assert.deepEqual((await refused.json()).userErrors[0].field, ["apiToken"]);
    const { rows } = await h.t.pool.query("select count(*)::int as n from base.cm__gov_requests r where r::text like '%sk_live_must_not_be_kept%'");
    assert.equal(rows[0].n, 0);
    assert.equal(await h.balance(order.customer), 10);
    const accepted = await h.admin("/modules/loyalty/redeem", { customerId: order.customer, points: 1 });
    assert.equal(accepted.status, 200);
  } finally {
    await h.close();
  }
});

test("a customer's export holds their loyalty records, and redaction removes them, queued events included", async () => {
  const h = await harness();
  try {
    const order = await h.pay("private@example.com");
    await h.drain();
    assert.equal((await h.admin("/modules/loyalty/redeem", { customerId: order.customer, points: 3 })).status, 200);
    const { rows: [row] } = await h.t.pool.query<{ id: string }>("select id from base.cm__customers where org_id = $1 and 'gid://shopify/Customer/' || legacy_id = $2", [h.shop.orgId, order.customer]);

    const exported = await h.admin(`/customers/${row.id}/privacy/data-request`, { by: "mike" });
    assert.equal(exported.status, 200);
    const held = (await exported.json()).modules?.loyalty;
    assert.equal(held?.points, 7);
    assert.equal(held.earnedOrders.length, 1);
    assert.deepEqual(held.events.map((e: { topic: string }) => e.topic).sort(), ["loyalty/earned", "loyalty/redeemed"]);

    const redacted = await h.admin(`/customers/${row.id}/privacy/redact`, { by: "mike", force: true });
    assert.equal(redacted.status, 200, await redacted.clone().text());
    const count = async (sql: string, ...args: string[]) => (await h.t.pool.query(sql, [h.shop.orgId, ...args])).rows[0].n;
    assert.equal(await count("select count(*)::int n from base.cm__mod_loyalty_balances where org_id = $1 and customer_id = $2", row.id), 0);
    assert.equal(await count("select count(*)::int n from base.cm__mod_loyalty_earned_orders where org_id = $1 and customer_id = $2", row.id), 0);
    assert.equal(await count("select count(*)::int n from base.cm__outbox where org_id = $1 and topic like 'loyalty/%' and payload::text like '%' || $2 || '%'", order.customer), 0);
    assert.equal(await count("select count(*)::int n from base.cm__outbox where org_id = $1 and topic like 'loyalty/%' and delivered_at is null"), 0);
    assert.equal((await h.drain()).examined, 0);
  } finally {
    await h.close();
  }
});

test("an invalid shop policy leaves the paid-order event to be retried once the policy is fixed", async () => {
  const h = await harness();
  try {
    const order = await h.pay("policy@example.com");
    await h.t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2)", [h.shop.orgId, JSON.stringify({ "cm.loyalty.earn": { level: 9 } })]);
    const broken = await h.drain();
    assert.deepEqual([broken.refused, broken.failed], [0, 1], "an unreadable policy is not a decision");
    await h.t.pool.query("delete from base.cm__gov_policy where org_id = $1", [h.shop.orgId]);
    await h.t.pool.query("update base.cm__module_deliveries set next_attempt_at = now() where org_id = $1", [h.shop.orgId]);
    const fixed = await h.drain();
    assert.equal(fixed.delivered, 1);
    assert.equal(await h.balance(order.customer), 10);
  } finally {
    await h.close();
  }
});
