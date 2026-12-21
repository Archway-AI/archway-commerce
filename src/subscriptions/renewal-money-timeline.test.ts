// TAXREV6 P2 1: a subscription renewal's sale and db/0732. The renewal writer (src/subscriptions/webhooks.ts createRecurringOrder, the same
// storage as m1/v1) stores the order with session `invoice:<invoice id>` and the invoice id, and its one sale with the payment intent when the
// invoice names one, else with the invoice id (two intents paid one invoice, or none could be matched). That sale is the order's placement
// payment either way: db/0732 numbers it first. A later payment of the order (an edit's own session or intent) is not, and an invoice id
// only places a sale on the order that invoice made.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { orders, sellingPlans } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { outstanding } from "../orders/edit-balance.ts";
import { upgradeMoneyTimeline } from "../orders/test-support.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world, type World } from "./test-support.ts";

describe("db/0732 and a renewal's sale (TAXREV6 P2 1)", () => {
  let w: World;
  let checkoutId: string;
  before(async () => {
    w = await world("renewseq", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }]);
    const started = await startCheckout(w, cart);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);
    checkoutId = started.checkout.id;
  });
  after(async () => { await settleBackgroundEmails(); await w.t.drop(); });

  const q = async (text: string, values: unknown[] = []) => (await w.t.pool.query(text, values)).rows;
  const row = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];
  /** A paid renewal: `split` two intents paid the invoice (CAD 2.50 + 6.50, Codex's shape), else one intent paid it all. */
  const renew = async (invoice: string, split: boolean) => {
    if (split) {
      w.stripe.invoicePayment(invoice, { payment: { type: "payment_intent", payment_intent: `pi_a_${invoice}` }, amount: 250 });
      w.stripe.invoicePayment(invoice, { payment: { type: "payment_intent", payment_intent: `pi_b_${invoice}` }, amount: 650 });
    } else w.stripe.paidInvoice(invoice, `pi_all_${invoice}`, 900, `ch_${invoice}`);
    const event = stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: invoice, total: 900, intent: null }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, invoice)));
    const [sale] = await q("select stripe_object_id from base.cm__payment_transactions where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    assert.equal(sale.stripe_object_id, split ? invoice : `pi_all_${invoice}`);
    return order;
  };
  /** An edit adding one A (CAD 20.00) by the cashier: numbered by its writer (db/0517), as m1/v1 numbered it. */
  const addA = async (orderId: string) => {
    const r = await w.admin(`/orders/${orderId}/edits`, { by: "review owner", changes: [{ op: "add", variantId: w.shop.A.id, quantity: 1 }] });
    assert.equal(r.status, 201, await r.text());
  };
  /** What m1/v1 stored: payments with no number. */
  const asOldWriters = (orderId: string) => q("update base.cm__payment_transactions set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, orderId]);
  const upgrade = () => upgradeMoneyTimeline(w.t.url).then(() => null, (e: Error) => e.message);
  const timeline = (orderId: string) => q("select kind, first, seq from base.cm__money_timeline_rows($1, $2) order by kind, seq", [w.shop.orgId, orderId]);

  test("a split-paid renewal and a single-intent one, each with a later edit: db/0732 numbers both, the sale first, and the balance is the same", async () => {
    const split = await renew("in_split_1", true);
    const single = await renew("in_single_1", false);
    const control = await renew("in_control_1", true);
    for (const o of [split, single, control]) await addA(o.id);
    const owed = await outstanding(w.t.db, await row(control.id));
    const [{ price_difference_minor: added }] = await q("select price_difference_minor from base.cm__order_edits where org_id = $1 and order_id = $2", [w.shop.orgId, control.id]);
    assert.equal(owed, BigInt(added), "the renewal is paid; the edit owes its addition");
    await asOldWriters(split.id);
    await asOldWriters(single.id);
    assert.equal(await upgrade(), null);
    for (const o of [split, single]) {
      const rows = await timeline(o.id);
      const payment = rows.find(r => r.kind === "payment")!, edit = rows.find(r => r.kind === "edit")!;
      assert.equal(payment.first, true);
      assert.ok(payment.seq !== null && BigInt(payment.seq) < BigInt(edit.seq));
      assert.equal(await outstanding(w.t.db, await row(o.id)), owed);
    }
  });

  test("a renewal's later payment (the edit's own intent and session) is not its placement payment: the order is listed and db/0732 stops", async () => {
    const order = await renew("in_split_2", true);
    await addA(order.id);
    await q(`insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, stripe_object_id, stripe_session_id,
        provider_event_id, created_at) values ($1, gen_random_uuid(), $2, 'sale', 'succeeded', 2000, 'CAD', 'pi_edit_2', 'cs_edit_2', 'evt_edit_2', now())`,
      [w.shop.orgId, order.id]);
    await asOldWriters(order.id);
    const stopped = await upgrade();
    assert.match(stopped ?? "", new RegExp(`order #${order.number}: payments\\+edit/refund/request: edit, payment \\(no number\\)`));
    const payments = await q(`select p.stripe_object_id, t.first from base.cm__money_timeline_rows($1, $2) t join base.cm__payment_transactions p
      on p.org_id = t.org_id and p.id = t.id order by p.stripe_object_id`, [w.shop.orgId, order.id]);
    assert.deepEqual(payments, [{ stripe_object_id: "in_split_2", first: true }, { stripe_object_id: "pi_edit_2", first: false }]);
    await q("update base.cm__payment_transactions set write_seq = nextval('base.cm__money_write_seq') where org_id = $1 and order_id = $2 and write_seq is null", [w.shop.orgId, order.id]);
  });

  // A second Stripe sale with the other renewal's id is refused by the database (cm__stripe_sale_payment_once), so the row is a capture: the
  // timeline reads captures too, and the link must still not place it.
  test("an invoice id places a payment only on the order that invoice made: another renewal's invoice id on this order is a later payment", async () => {
    const order = await renew("in_split_3", true);
    const other = await renew("in_split_4", true);
    await addA(order.id);
    await q(`insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, stripe_object_id, provider_event_id,
        created_at) values ($1, gen_random_uuid(), $2, 'capture', 'succeeded', 2000, 'CAD', $3, 'evt_other_3', now())`, [w.shop.orgId, order.id, other.stripeInvoiceId]);
    await asOldWriters(order.id);
    await asOldWriters(other.id);
    const stopped = await upgrade();
    assert.match(stopped ?? "", new RegExp(`order #${order.number}: payments\\+edit/refund/request: `));
    assert.doesNotMatch(stopped ?? "", new RegExp(`order #${other.number}:`));
    const payments = await q(`select p.stripe_object_id, t.first from base.cm__money_timeline_rows($1, $2) t join base.cm__payment_transactions p
      on p.org_id = t.org_id and p.id = t.id order by p.amount_minor`, [w.shop.orgId, order.id]);
    assert.deepEqual(payments, [{ stripe_object_id: "in_split_3", first: true }, { stripe_object_id: "in_split_4", first: false }]);
  });
});
