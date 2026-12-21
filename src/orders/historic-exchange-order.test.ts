// TAXREC15 item 1 (Codex TAXREV13 P1): a historic refund (no write_seq: checkout/backfill-refunds.ts wrote it after db/0732) on an order whose later
// money is an exchange charge, a numbered payment that is not a placement payment. Two CAD 10 items sold and captured CAD 20; CAD 2 goodwill
// refunded; then an exchange of one CAD 10 item for a CAD 20 item, its own CAD 10 charge succeeded. Price and gross payments are both CAD 30:
// nothing is owed. The exchange charge counts after the historic refund, so the goodwill settles nothing. Exchanges cannot be created through
// the API while FENCE1 stands, so the return and its settlement are written by hand and the real Stripe event goes through the real webhook.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { and, eq } from "drizzle-orm";
import { orders } from "../db/schema.ts";
import { directRefundRoom } from "./edit-balance.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "./test-support.ts";

describe("a historic goodwill refund before a paid exchange leaves nothing owed", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("hexch"); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  async function exchangeOrder(k: number) {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.number}/refunds`, { amountMinor: 200, reason: "Goodwill" }, 201);
    const returnId = crypto.randomUUID();
    await w.t.pool.query(
      `insert into base.cm__returns (org_id, id, legacy_id, order_id, number, status, requested_by, net_difference_minor, approved_at)
       values ($1, $2, $3, $4, 1, 'open', 'test', 1000, now())`, [w.shop.orgId, returnId, 9_100_000 + k, order.id]);
    const settlementId = crypto.randomUUID();
    const session = `cs_test_hexch_${k}`;
    await w.t.pool.query(
      `insert into base.cm__return_settlements (org_id, id, return_id, order_id, direction, method, status, amount_minor, currency, stripe_checkout_session_id)
       values ($1, $2, $3, $4, 'charge', 'payment_link', 'pending', 1000, $5, $6)`, [w.shop.orgId, settlementId, returnId, order.id, order.currency, session]);
    const paid = stripeEvent("checkout.session.completed", {
      id: session, object: "checkout.session", payment_status: "paid", amount_total: 1000, currency: "cad", payment_intent: `pi_test_hexch_${k}`,
      metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: returnId, return_settlement_id: settlementId },
    });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    return order;
  }

  async function reads(number: number) {
    const detail = await w.ok("GET", `/orders/${number}`, undefined);
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.equal(res.status, 200);
    const [head, ...rows] = (await res.text()).trim().split("\n").map(l => l.split(","));
    const row = rows.find(r => r[0] === `#${number}`)!;
    const [row2] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.number, number)));
    const room = String((await directRefundRoom(w.t.db, row2)).refundable);
    return { room, owed: detail.order.amountOwedMinor, total: detail.order.currentTotalMinor, csv: row[head.indexOf("Outstanding Balance")] };
  }

  test("Codex TAXREV13: owed 0 and Outstanding Balance 0.00, the goodwill refund numbered or historic", async () => {
    const numbered = await exchangeOrder(1);
    const historic = await exchangeOrder(2);
    // What the backfill writes: the refund with no number (checkout/backfill-refunds.ts).
    await w.t.pool.query("update base.cm__refunds set write_seq = null where org_id = $1 and order_id = $2", [w.shop.orgId, historic.id]);
    const { rows } = await w.t.pool.query(`select p.stripe_object_id as object, t.first from base.cm__money_timeline_rows($1, $2) t
      join base.cm__payment_transactions p on p.id = t.id where t.kind = 'payment' order by t.seq`, [w.shop.orgId, historic.id]);
    assert.deepEqual(rows.map(r => r.first), [true, false], "the original sale is the placement payment, the exchange charge is not");
    // The checkout adds CAD 5 shipping: price and gross payments are both CAD 35.
    const want = { room: "3300", owed: "0", total: "3500", csv: "0.00" };
    assert.deepEqual(await reads(numbered.number), want, "numbered control");
    assert.deepEqual(await reads(historic.number), want, "historic refund");
  });
});
