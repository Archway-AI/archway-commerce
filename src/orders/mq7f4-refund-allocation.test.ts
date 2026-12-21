// A return's refund request records what each returned line is credited (cm__gov_requests.return_line_amounts),
// and refunds/create names the lines with those credits, split into subtotal and tax by each line's own ratio. The ledger filled the
// credits greedily in the order the lines came, ignoring which line carried the restocking fee, so the fee's shortfall landed on whichever line came
// last: in about half of the runs of Opus's case (2 of 3 B and 1 A back, a 15% fee on A) A was paid back in full and B short, and the refund's tax
// was wrong. Each line's fee now comes off that line; what the return keeps back as a whole (its shipping fee, an exchange) is shared over the lines
// in proportion, the odd cents by line id. The same lines get the same credits whatever order they come in.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { derivedLegacyId } from "../admin-graphql/gids.ts";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orders, shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { allocateReturnRefund } from "./return-refund-balance.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

const permutations = <T>(xs: T[]): T[][] => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
const cents = (s: string | number) => Math.round(Number(s) * 100);

describe("a return refund's credit per line", () => {
  test("each line's fee comes off that line, whatever order the lines come in or how their ids sort", () => {
    // Opus's case: A (1 unit, 2260 with tax) carries a 15% fee (339); B (2 of 3 units) is worth 2260. Everything that arrived is refunded.
    for (const [idA, idB] of [["a-line", "b-line"], ["z-line", "b-line"]]) {
      const lines = [{ lineId: idA, left: 2260n, fee: 339n }, { lineId: idB, left: 2260n, fee: 0n }];
      for (const order of permutations(lines)) {
        assert.deepEqual(allocateReturnRefund(4181n, order), { [idA]: 1921n, [idB]: 2260n }, JSON.stringify(order, (_k, v) => typeof v === "bigint" ? String(v) : v));
      }
    }
  });

  test("what the return keeps back as a whole is shared in proportion, the odd cents by line id, the same in every order", () => {
    const lines = [{ lineId: "l1", left: 1000n, fee: 0n }, { lineId: "l2", left: 2000n, fee: 100n }, { lineId: "l3", left: 333n, fee: 0n }];
    const amount = 3233n - 101n; // a return shipping fee of 1.01 off the whole
    const results = permutations(lines).map((order) => allocateReturnRefund(amount, order));
    for (const r of results) assert.deepEqual(r, results[0]);
    const r = results[0];
    assert.equal(Object.values(r).reduce((a, b) => a + b, 0n), amount);
    for (const l of lines) assert.ok(r[l.lineId] <= l.left - l.fee, `${l.lineId} is credited no more than its value less its own fee`);
    assert.ok(r.l2 > r.l1 && r.l1 > r.l3, JSON.stringify(r, (_k, v) => typeof v === "bigint" ? String(v) : v));
  });
});

describe("a taxed return refund with both line ID orders", () => {
  let w: OrderWorld;
  let placed = 0;
  before(async () => {
    w = await orderWorld("f4alloc", { stockA: 10 });
    await w.t.pool.query(`
      create function test_order_line_ids() returns trigger language plpgsql as $$
      begin
        new.id := (case when new.variant_id = tg_argv[0]::uuid then tg_argv[1] else tg_argv[2] end)::uuid;
        return new;
      end;
      $$`);
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  async function taxedOrder(idA: string, idB: string) {
    // Assign the IDs before the checkout writes any rows that reference the order lines.
    await w.t.pool.query(`
      create or replace trigger test_order_line_ids before insert on base.cm__order_lines
      for each row execute function test_order_line_ids('${w.shop.A.id}', '${idA}', '${idB}')
    `);
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxAmount = 650;
    const cart = [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 3 }];
    const c = await beginCheckout(w.app, w.shop, w.stripe, cart, [], `alloc${++placed}@example.com`);
    const session = sessionObject({ checkoutId: c.checkout.id, orgId: w.shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) + 650, paymentIntent: `pi_f4_alloc_${placed}`, tax: { amount: 650 } });
    const cartLines = c.checkout.lines as { lineId: string; variantId: string }[];
    const done = stripeEvent("checkout.session.completed", { ...session, line_items: { has_more: false, data: cartLines.map((l) => ({ metadata: { cart_line_id: l.lineId }, amount_tax: l.variantId === w.shop.A.id ? 260 : 390 })) } });
    assert.equal((await deliver(w.app, w.shop.orgId, done)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, c.sessionId)));
    await w.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxAmount = 0;
    return order;
  }

  const cases = [
    ["A first", "00000000-0000-7000-8000-000000000001", "00000000-0000-7000-8000-000000000002"],
    ["B first", "00000000-0000-7000-8000-000000000004", "00000000-0000-7000-8000-000000000003"],
  ] as const;
  for (const [name, idA, idB] of cases) {
    test(`A is credited its value less its own fee, B its value, and the tax is each line's own (${name})`, async () => {
      const order = await taxedOrder(idA, idB);
      const { rows } = await w.t.pool.query("select id, variant_id, tax_minor from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
      const A = rows.find((r) => r.variant_id === w.shop.A.id)!, B = rows.find((r) => r.variant_id === w.shop.B.id)!;
      assert.deepEqual([A.tax_minor, B.tax_minor].map(String), ["260", "390"], "A is taxed 2.60, B 3.90");
      assert.deepEqual([A.id, B.id], [idA, idB]);
      await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      const ret = (await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [
        { lineItemId: B.id, quantity: 2, returnReason: "SIZE_TOO_SMALL" },
        { lineItemId: A.id, quantity: 1, returnReason: "SIZE_TOO_SMALL", restockingFee: { percentage: 15 } },
      ] }, 201)).return;
      const approved = (await w.ok("POST", `/returns/${ret.id}/approve`, {})).return;
      await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: approved.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
      await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201);
      const body = (await w.rendered("refunds/create")).filter((r: Json) => r.row.id === order.legacyId.toString()).at(-1)!.body as Json;
      const byLine = new Map<number, Json>(body.refund_line_items.map((l: Json) => [l.line_item_id, l]));
      const a = byLine.get(Number(derivedLegacyId(A.id)))!, b = byLine.get(Number(derivedLegacyId(B.id)))!;
      // A: 20.00 + 2.60 tax = 22.60, less 15% (3.39) = 19.21, of which tax is A's own share: 19.21 x 2.60 / 22.60 = 2.21.
      // B: two of three units of 30.00 + 3.90 = 22.60, all of it, of which tax 2.60.
      assert.deepEqual([cents(a.subtotal) + cents(a.total_tax), cents(a.total_tax)], [1921, 221], `A ${JSON.stringify(a)}`);
      assert.deepEqual([cents(b.subtotal) + cents(b.total_tax), cents(b.total_tax)], [2260, 260], `B ${JSON.stringify(b)}`);
      const lineTax = body.refund_line_items.reduce((n: number, l: Json) => n + cents(l.total_tax), 0);
      assert.equal(lineTax, 481, "the refund's tax is the lines' tax");
      assert.equal(body.transactions.reduce((n: number, t: Json) => n + cents(t.amount), 0), 4181);
    });
  }
});
