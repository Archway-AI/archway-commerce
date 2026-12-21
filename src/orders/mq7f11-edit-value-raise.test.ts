// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// Regression tests for an unpaid edit that raises a line's value, and the stock after it. Every state change goes through the admin routes; no Stripe wrapper.
// Order: A x2 (20.00 each), B x1 (10.00), 5.00 shipping = 55.00.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("an unpaid edit that raised a line's value, and a staged edit after a cancel refund", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("mq7f11s2", { stockA: 100 }); });
  after(async () => { await w.done(); });

  const lineOf = async (order: Json, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3", [w.shop.orgId, order.id, variantId])).rows[0].id as string;
  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded, total_minor::int as total from base.cm__orders where id = $1", [order.id])).rows[0];
  const lines = async (order: Json) => (await w.t.pool.query("select variant_id, quantity, edited_quantity, discount_minor::int as discount, edit_discount_minor::int as edit_discount from base.cm__order_lines where order_id = $1 order by id", [order.id])).rows;
  const _edits = async (order: Json) => (await w.t.pool.query("select price_difference_minor::int as diff, paid_minor::int as paid, changes from base.cm__order_edits where order_id = $1 order by created_at", [order.id])).rows;
  const brief = (r: { status: number; json: Json }) => ({ status: r.status, amount: r.json.refund?.amountMinor, error: r.json.error ? String(r.json.error).slice(0, 220) : undefined });
  const amountRefund = (order: Json, amountMinor: number) => w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason: "edit credit" });
  const lineRefund = (order: Json, lineId: string, quantity: number, restockType = "NO_RESTOCK") =>
    w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineId, quantity, restockType }] });
  const begin = async (order: Json) => (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;

  /** A x2, B x1. `discount`: edit 1 gives A 5.00 off and its credit is refunded. `remove`: edit 2 removes that discount (left owed). */
  async function setup(o: { discount: boolean; remove: boolean }) {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }]);
    const a = await lineOf(order, w.shop.A.id);
    if (o.discount) {
      const s1 = await begin(order);
      await w.ok("POST", `/edit-sessions/${s1.id}/line-items/${a}/discounts`, { discount: { description: "sorry", fixedValue: { amount: "5.00" } } }, 201);
      await w.ok("POST", `/edit-sessions/${s1.id}/commit`, {}, 201);
      assert.equal((await amountRefund(order, 500)).status, 201, "the discount's credit is refunded by amount");
    }
    if (o.remove) {
      const s2 = await begin(order);
      const restored = (s2.lines as Json[]).find((l) => l.discount)?.discount;
      await w.ok("DELETE", `/edit-sessions/${s2.id}/discounts/${restored.id}`, undefined);
      await w.ok("POST", `/edit-sessions/${s2.id}/commit`, { collectBalance: "later" }, 201);
    }

    return { order, a };
  }

  const refundedOf = async (order: Json) => Number((await money(order)).refunded);
  const ship = async (order: Json) => assert.equal((await w.admin("POST", `/orders/${order.number}/fulfillments`, {})).status, 201);

  for (const route of ["line", "return"] as const) {
    test.skip(`2d S2 (${route}): discount added and its 5.00 refunded, discount removed (owed again), then A x2 by ${route} is refused until the edit is settled`, async () => {
      const { order, a } = await setup({ discount: true, remove: true });
      if (route === "line") {
        const r = await lineRefund(order, a, 2);
        assert.equal(r.status, 409, JSON.stringify(brief(r)));
        assert.match(String(r.json.error), /Settle the outstanding edit/);
      } else {
        await ship(order);
        const made = await w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: a, quantity: 2, returnReason: "OTHER" }] });
        assert.equal(made.status, 409, JSON.stringify(made.json));
        assert.match(String(made.json.error), /Settle the outstanding edit/);
      }
      assert.equal(await refundedOf(order), 500, "only the credit refund left");
    });

    test.skip(`2d control (${route}): the discount kept and its 5.00 refunded, A x2 by ${route} pays 35.00`, async () => {
      const { order, a } = await setup({ discount: true, remove: false });
      if (route === "line") {
        const r = await lineRefund(order, a, 2);
        assert.equal(r.status, 201, JSON.stringify(brief(r)));
        assert.equal(r.json.refund.amountMinor, 3500);
      } else {
        await ship(order);
        const made = await w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: a, quantity: 2, returnReason: "OTHER" }] });
        assert.equal(made.status, 201, JSON.stringify(made.json));
        const ret = made.json.return as Json;
        const got = await w.ok("GET", `/returns/${ret.id}`, undefined);
        const d = (got.return ?? got) as Json;
        await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: d.version, returnLineItems: d.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
        const back = await w.admin("POST", `/returns/${ret.id}/refund`, {});
        assert.equal(back.status, 201, JSON.stringify(brief(back)));
        assert.equal(back.json.refund.amountMinor, 3500);
      }
    });
  }

  test("2d control: no edits, A x2 by line pays 40.00", async () => {
    const { order, a } = await setup({ discount: false, remove: false });
    const r = await lineRefund(order, a, 2);
    assert.equal(r.status, 201);
    assert.equal(r.json.refund.amountMinor, 4000);
  });

  test.skip("2e: B x4, line refund B x3 CANCEL releases 3 units; a staged edit cannot take B below the 3 the refund cancelled, and cutting the one left releases only that", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 4 }]);
    const b = await lineOf(order, w.shop.B.id);
    const committed = async () => Number((await w.t.pool.query("select committed from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [w.shop.orgId, w.shop.B.id])).rows[0].committed);
    const start = await committed();
    assert.equal((await lineRefund(order, b, 3, "CANCEL")).status, 201);
    assert.equal(await committed(), start - 3);
    const s = await begin(order);
    const zero = await w.admin("PUT", `/edit-sessions/${s.id}/line-items/${b}/quantity`, { quantity: 0 });
    assert.equal(zero.status, 409, JSON.stringify(zero.json));
    assert.match(String(zero.json.error), /already cancelled by a refund/);
    assert.equal((await w.admin("PUT", `/edit-sessions/${s.id}/line-items/${b}/quantity`, { quantity: 3 })).status, 200);
    assert.equal((await w.admin("POST", `/edit-sessions/${s.id}/commit`, {})).status, 201);
    assert.equal(await committed(), start - 4, "the three units the refund released are not released again");
  });
});
