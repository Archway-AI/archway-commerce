// Cancelling an order can cancel its subscription too (cm.order.cancel with cancelSubscription). Everything goes through the real admin route, the real
// webhook route and the real governance run, against a fake Stripe that records each subscription call with its idempotency key.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { ACTION_ENTRIES } from "../events/manifest.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { orders, outbox, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

describe("cancelling an order and its subscription", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  let n = 0;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subcancel");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [row] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${row.legacyId}`;
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  /** A paid subscription order with its contract, made through the checkout and the webhook as Stripe sends them. */
  async function subscribe() {
    const i = ++n;
    const sub = `sub_cancel_${i}`;
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }], `cancel${i}@example.com`);
    const started = await startCheckout(w, cart);
    assert.equal((await post(subscriptionSessionEvent(w, started, { subscription: sub, invoice: `in_cancel_${i}`, email: `cancel${i}@example.com` }))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, sub));
    const [order] = await w.t.db.select().from(orders).where(eq(orders.id, contract.originOrderId!));
    return { sub, contract, order, started };
  }
  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const cancelKeyed = (order: { number: number }, key: string) =>
    w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/cancel`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ reason: "fraud", restock: false, by: "mike", cancelSubscription: true }),
    });
  const contractOf = async (id: string) => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, id)))[0];
  const topics = async (topic: string) => (await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, topic)))).length;
  const stripeCancels = (sub: string) => w.stripe.subscriptionCalls.filter((c) => c.kind === "cancel" && c.id === sub);

  test("admin can find just the originating order's contracts and limit the newest results", async () => {
    const first = await subscribe();
    const second = await subscribe();
    const list = async (query: string) => {
      const res = await w.admin(`/subscription-contracts${query}`, {}, "GET");
      assert.equal(res.status, 200);
      return (await res.json() as { contracts: { id: string }[] }).contracts.map((c) => c.id);
    };
    const filter = `?originOrderId=${first.order.id}`;
    assert.deepEqual(await list(`${filter}&limit=50`), [first.contract.id]);
    assert.deepEqual(await list(`${filter}&limit=1`), [first.contract.id]);
    assert.deepEqual(await list(`${filter}&customerId=${second.contract.customerId}`), []);
    assert.deepEqual(await list("?limit=1"), [second.contract.id]);
    assert.deepEqual((await list("?limit=500")).slice(0, 2), [second.contract.id, first.contract.id]);
    assert.deepEqual((await list("")).slice(0, 2), [second.contract.id, first.contract.id]);
  });

  test("admin rejects malformed order filters and invalid subscription contract limits", async () => {
    for (const query of ["originOrderId=", "originOrderId=invalid", "limit=", "limit=0", "limit=501", "limit=1.5", "limit=1e2", "limit=2x"]) {
      assert.equal((await w.admin(`/subscription-contracts?${query}`, {}, "GET")).status, 400, query);
    }
  });

  test("the default leaves the subscription alone", async () => {
    const { sub, contract, order } = await subscribe();
    const res = await w.admin(`/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.equal(res.status, 200);
    const body = await res.json() as Json;
    assert.equal(body.order.status, "cancelled");
    assert.equal("subscriptionContract" in body, false);
    assert.equal((await contractOf(contract.id)).status, "active");
    assert.deepEqual(stripeCancels(sub), []);
  });

  test("true cancels the order and the contract once, at Stripe and here, and queues the cancel event", async () => {
    const { sub, contract, order } = await subscribe();
    const cancelsBefore = await topics("subscription_contracts/cancel");
    const res = await w.admin(`/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike", cancelSubscription: true });
    assert.equal(res.status, 200);
    const body = await res.json() as Json;
    assert.equal(body.order.status, "cancelled");
    assert.equal(body.subscriptionContract.status, "cancelled");
    const after = await contractOf(contract.id);
    assert.deepEqual([after.status, after.nextBillingAt, after.cancelledAt !== null], ["cancelled", null, true]);
    assert.equal(stripeCancels(sub).length, 1);
    assert.equal(await topics("subscription_contracts/cancel") - cancelsBefore, 1);
    const events = await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "subscription_contracts/cancel"))).orderBy(asc(outbox.createdAt));
    const payload = events.at(-1)!.payload as Json;
    assert.deepEqual(problems(EVENT_CATALOGUE["subscription_contracts/cancel"].payload, payload), []);
    assert.equal(payload.status, "CANCELLED");

    // Stripe's own `customer.subscription.deleted` finds the contract already cancelled and queues nothing more.
    assert.equal((await post(subscriptionEvent(w, "deleted", contract.checkoutId, { id: sub, status: "canceled" }))).status, 200);
    assert.equal(await topics("subscription_contracts/cancel") - cancelsBefore, 1);
  });

  test("the same request again, and a second request, change and send nothing more", async () => {
    const { sub, contract, order } = await subscribe();
    const first = await cancelKeyed(order, "cancel-both-1");
    assert.equal(first.status, 200);
    const cancelEvents = await topics("subscription_contracts/cancel");
    const again = await cancelKeyed(order, "cancel-both-1");
    assert.equal(again.status, 200, "the same request again (same Idempotency-Key) is answered with the first result and does nothing more (CONC-08)");
    const third = await w.admin(`/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike", cancelSubscription: true });
    assert.equal(third.status, 409, "the order is already cancelled");
    assert.equal(stripeCancels(sub).length, 1);
    assert.equal(await topics("subscription_contracts/cancel"), cancelEvents);
    assert.equal((await contractOf(contract.id)).status, "cancelled");
  });

  test("an order whose subscription was already cancelled cancels without another Stripe call", async () => {
    const { sub, contract, order } = await subscribe();
    assert.equal((await w.admin(`/subscription-contracts/${contract.id}/cancel`, { by: "mike" })).status, 200);
    assert.equal(stripeCancels(sub).length, 1);
    const res = await w.admin(`/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike", cancelSubscription: true });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as Json).subscriptionContract, null);
    assert.equal(stripeCancels(sub).length, 1);
  });

  test("a renewal order cancels its contract too", async () => {
    const { sub, contract, started } = await subscribe();
    const invoice = invoiceObject(w, started.checkout.id, { id: `in_renew_${sub}`, total: 810, periodEnd: NEXT_PERIOD_END + 14 * 86400, intent: `pi_renew_${sub}` });
    const inv = { ...invoice, parent: { subscription_details: { subscription: sub, metadata: { org_id: w.shop.orgId, checkout_id: started.checkout.id } } } };
    assert.equal((await post(stripeEvent("invoice.paid", inv))).status, 200);
    const [renewal] = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, `in_renew_${sub}`));
    assert.ok(renewal, "the renewal made an order");
    const res = await w.admin(`/orders/${renewal.number}/cancel`, { reason: "customer", restock: true, by: "mike", cancelSubscription: true });
    assert.equal(res.status, 200);
    assert.equal((await contractOf(contract.id)).status, "cancelled");
    assert.equal(stripeCancels(sub).length, 1);
  });

  test("an order that has shipped is refused and the subscription is not touched", async () => {
    const { sub, contract, order } = await subscribe();
    await w.t.db.update(orders).set({ financialStatus: "paid" }).where(eq(orders.id, order.id));
    const made = await w.admin(`/orders/${order.number}/fulfillments`, {});
    assert.equal(made.status, 201, await made.clone().text());
    const refused = await w.admin(`/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike", cancelSubscription: true });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as Json).error, /shipped/);
    assert.equal((await contractOf(contract.id)).status, "active");
    assert.deepEqual(stripeCancels(sub), []);
  });

  test("when Stripe cannot be reached nothing changes, and the same request can be run again", async () => {
    const { sub, contract, order } = await subscribe();
    w.stripe.failSubscriptionCalls = true;
    try {
      const failed = await w.admin(`/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike", cancelSubscription: true });
      assert.ok(failed.status >= 500 || failed.status === 502, `refused (${failed.status})`);
    } finally { w.stripe.failSubscriptionCalls = false; }
    const [still] = await w.t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(still.status, "open");
    assert.equal((await contractOf(contract.id)).status, "active");
    const retry = await w.admin(`/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike", cancelSubscription: true });
    assert.equal(retry.status, 200);
    assert.equal(stripeCancels(sub).length, 1);
  });

  test("a shipment made while Stripe is cancelling is refused, so the order and the subscription end together (REV-07)", async () => {
    const { sub, contract, order } = await subscribe();
    await w.t.db.update(orders).set({ financialStatus: "paid" }).where(eq(orders.id, order.id));
    let shipped: number | null = null;
    w.stripe.duringSubscriptionCancel = async () => { shipped = (await w.admin(`/orders/${order.number}/fulfillments`, {})).status; };
    try {
      const res = await w.admin(`/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike", cancelSubscription: true });
      assert.equal(res.status, 200, await res.clone().text());
    } finally { w.stripe.duringSubscriptionCancel = null; }
    assert.equal(shipped, 409, "the order is reserved for cancellation");
    const [after] = await w.t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(after.status, "cancelled");
    assert.equal((await contractOf(contract.id)).status, "cancelled");
    assert.equal(stripeCancels(sub).length, 1);
  });

  test("a reservation holds other cancels and shipments for its lease, then lapses; a failed Stripe call gives it up (REV-07)", async () => {
    const { contract, order } = await subscribe();
    await w.t.db.update(orders).set({ financialStatus: "paid" }).where(eq(orders.id, order.id));
    const body = { reason: "customer", restock: true, by: "mike", cancelSubscription: true };
    await w.t.pool.query("update base.cm__orders set cancel_reserved_by = 'someone-else', cancel_reserved_at = now() where id = $1", [order.id]);
    assert.equal((await w.admin(`/orders/${order.number}/fulfillments`, {})).status, 409);
    const blocked = await w.admin(`/orders/${order.number}/cancel`, body);
    assert.equal(blocked.status, 409);
    assert.match(((await blocked.json()) as Json).error, /being cancelled/);
    await w.t.pool.query("update base.cm__orders set cancel_reserved_at = now() - interval '1 hour' where id = $1", [order.id]);
    w.stripe.failSubscriptionCalls = true;
    try { assert.ok((await w.admin(`/orders/${order.number}/cancel`, body)).status >= 500); } finally { w.stripe.failSubscriptionCalls = false; }
    const [released] = (await w.t.pool.query("select status, cancel_reserved_by from base.cm__orders where id = $1", [order.id])).rows;
    assert.deepEqual([released.status, released.cancel_reserved_by], ["open", null], "Stripe failed: nothing is held and nothing changed");
    assert.equal((await w.admin(`/orders/${order.number}/cancel`, body)).status, 200);
    assert.equal((await contractOf(contract.id)).status, "cancelled");
  });

  test("cancelSubscription must be true or false, and the manifest and the catalogue say so", async () => {
    const { order } = await subscribe();
    assert.equal((await w.admin(`/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike", cancelSubscription: "yes" })).status, 400);
    const params = ACTION_ENTRIES["cm.order.cancel"].params;
    assert.equal(params.properties!.body.properties!.cancelSubscription.type, "boolean");
    assert.deepEqual(params.properties!.body.required, ["reason", "restock"]);
    assert.ok(EVENT_CATALOGUE["subscription_contracts/cancel"].emittedBy.includes("cm.order.cancel"));
  });
});
