// Text a shopper typed on a cart goes with them when they are erased: the checkout's note and the line attributes (an engraving), on the cart and on
// the checkout's copy of its lines. Every amount stays as it was.
// An order's own lines are cleared once the order is made or cancelled (db/0754): erasure-order-lines.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { writeCart } from "../cart/cart.ts";
import { deliver, newCart, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { erase } from "./erasure-test-support.ts";

const engraving = (text: string) => [{ key: "engraving", value: text }];

/** A cart with an engraving and a note, at checkout. */
async function typedCheckout(w: OrderWorld, email: string, words: string) {
  const cart = await newCart(w.shop, [{ variant: w.shop.B, quantity: 2, attributes: engraving(`engrave-${words}`) }], [], email);
  await writeCart(w.shop.ctx, { kind: "note", note: `note-${words}` }, `gid://shopify/Cart/${cart.token}?key=${cart.key}`);
  assert.ok((await w.app.request(`/checkout/${cart.token}?key=${cart.key}`)).status < 400);
  const { rows: [checkout] } = await w.t.pool.query("select id, stripe_session_id, total_minor, note from base.cm__checkouts where org_id = $1 and cart_id = $2", [w.shop.orgId, cart.id]);
  assert.equal(checkout.note, `note-${words}`);
  return { cart, checkout };
}

async function pay(w: OrderWorld, started: Awaited<ReturnType<typeof typedCheckout>>, email: string, intent: string) {
  const session = sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.checkout.stripe_session_id, amountTotal: Number(started.checkout.total_minor), email, paymentIntent: intent });
  assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", session))).status, 200);
}

async function typed(w: OrderWorld, cartIds: string[]) {
  const q = async (text: string) => (await w.t.pool.query(text, [w.shop.orgId, cartIds])).rows;
  return {
    cartLines: await q("select attributes from base.cm__cart_lines where org_id = $1 and cart_id = any($2) order by cart_id, id"),
    checkouts: await q("select note, lines from base.cm__checkouts where org_id = $1 and cart_id = any($2) order by cart_id, id"),
  };
}

async function money(w: OrderWorld) {
  const q = async (text: string) => (await w.t.pool.query(text, [w.shop.orgId])).rows;
  return {
    orders: await q("select id, currency, subtotal_minor, discount_minor, shipping_minor, tax_minor, total_minor, stripe_amount_total_minor, captured_minor, refunded_minor, financial_status from base.cm__orders where org_id = $1 order by id"),
    orderLines: await q("select id, quantity, unit_price_minor, discount_minor, tax_minor from base.cm__order_lines where org_id = $1 order by id"),
    checkouts: await q("select id, currency, subtotal_minor, discount_minor, shipping_minor, tax_minor, total_minor, lines from base.cm__checkouts where org_id = $1 order by id")
      .then((rows) => rows.map((r) => ({ ...r, lines: r.lines.map(({ attributes: _, ...line }: Record<string, unknown>) => line) }))),
    payments: await q("select id, kind, status, amount_minor from base.cm__payment_transactions where org_id = $1 order by id"),
  };
}

test("erasing a customer removes the note and line attributes of their carts and checkouts, and no amount changes", async () => {
  const w = await orderWorld("typedtext");
  try {
    const email = "typed@zqr-text.test";
    const paid = await typedCheckout(w, email, "paid");
    await pay(w, paid, email, "pi_typed_1");
    const open = await typedCheckout(w, email, "open");
    const other = await typedCheckout(w, "other@zqr-text.test", "bystander");
    const [{ customer_id: customerId }] = (await w.t.pool.query("select customer_id from base.cm__orders where org_id = $1", [w.shop.orgId])).rows;

    const theirs = [paid.cart.id, open.cart.id];
    const before = await typed(w, theirs);
    assert.match(JSON.stringify(before.cartLines), /engrave-paid|engrave-open/);
    const bystander = await typed(w, [other.cart.id]);
    const amounts = await money(w);

    await erase(w, customerId);

    const after = await typed(w, theirs);
    assert.equal(after.cartLines.length, 2);
    for (const line of after.cartLines) assert.deepEqual(line.attributes, []);
    assert.equal(after.checkouts.length, 2);
    for (const checkout of after.checkouts) {
      assert.equal(checkout.note, null);
      assert.deepEqual(checkout.lines.map((l: { attributes: unknown }) => l.attributes), [[]]);
    }
    assert.deepEqual(await typed(w, [other.cart.id]), bystander, "another shopper's words stay");
    assert.deepEqual(await money(w), amounts);

    // The checkout that was still open can still be paid: its order has the same money and none of the words.
    await pay(w, open, email, "pi_typed_2");
    const { rows: [order] } = await w.t.pool.query(`select o.total_minor, o.note, l.quantity, l.attributes from base.cm__orders o join base.cm__order_lines l on l.org_id = o.org_id and l.order_id = o.id
      where o.org_id = $1 and o.stripe_checkout_session_id = $2`, [w.shop.orgId, open.checkout.stripe_session_id]);
    assert.deepEqual(order, { total_minor: open.checkout.total_minor, note: null, quantity: 2, attributes: [] });
  } finally { await w.done(); }
});
