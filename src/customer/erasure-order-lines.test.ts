// The words typed on an order line (an engraving, the name a book prints) go with an erased person once the line has nothing left to print them:
// the order is fulfilled or cancelled. An order still to be made keeps them, because they are what gets made. Every other column of a line stays.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withTx } from "../db/client.ts";
import { cancelFulfillment } from "../fulfillment/service.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { erase } from "./erasure-test-support.ts";

type Order = Awaited<ReturnType<OrderWorld["place"]>>;

/** A paid order with one engraved line per word, `quantity` units each. */
async function engraved(w: OrderWorld, email: string, words: string[], quantity = 1) {
  const lines = words.map((word) => ({ variant: w.shop.B, quantity, attributes: [{ key: "engraving", value: word }] }));
  return w.place(lines, { email });
}
const fulfil = (w: OrderWorld, order: Order, body: Record<string, unknown> = {}) => w.ok("POST", `/orders/${order.number}/fulfillments`, body, 201);
const cancel = (w: OrderWorld, order: Order) => w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });

const wordsOn = async (w: OrderWorld, order: Order) => (await w.t.pool.query("select attributes from base.cm__order_lines where org_id = $1 and order_id = $2 order by attributes::text", [w.shop.orgId, order.id]))
  .rows.flatMap((r) => (r.attributes as { value: string }[]).map((a) => a.value));
const thanks = async (w: OrderWorld, order: Order) => (await w.app.request(`/orders/thanks?session_id=${order.stripeCheckoutSessionId}`)).text();
/** Every line without its words, and every order's and payment's money. */
async function books(w: OrderWorld) {
  const q = async (text: string) => (await w.t.pool.query(text, [w.shop.orgId])).rows;
  return {
    lines: await q("select to_jsonb(l) - 'attributes' as line from base.cm__order_lines l where org_id = $1 order by id"),
    orders: await q("select id, currency, subtotal_minor, discount_minor, shipping_minor, tax_minor, total_minor, stripe_amount_total_minor, captured_minor, refunded_minor, financial_status, fulfillment_status, status from base.cm__orders where org_id = $1 order by id"),
    payments: await q("select id, kind, status, amount_minor from base.cm__payment_transactions where org_id = $1 order by id"),
  };
}
const customerOf = async (w: OrderWorld, order: Order) => String((await w.t.pool.query("select customer_id from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id])).rows[0].customer_id);

test("erasure clears the line attributes of fulfilled and cancelled orders, and keeps the ones still to be made", async () => {
  const w = await orderWorld("erasurelines");
  try {
    const email = "engraved@zqr-lines.test";
    const shipped = await engraved(w, email, ["for-shipped"]);
    await fulfil(w, shipped);
    const cancelled = await engraved(w, email, ["for-cancelled"]);
    await cancel(w, cancelled);
    const waiting = await engraved(w, email, ["for-waiting"]);
    const half = await engraved(w, email, ["for-half"], 2);
    const [{ id: halfLine }] = (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, half.id])).rows;
    await fulfil(w, half, { lines: [{ orderLineId: halfLine, quantity: 1 }] });
    const other = await engraved(w, "other@zqr-lines.test", ["for-bystander"]);
    await fulfil(w, other);
    const customerId = await customerOf(w, shipped);

    assert.match(await thanks(w, shipped), /for-shipped/);
    const before = await books(w);

    await erase(w, customerId);

    assert.deepEqual(await wordsOn(w, shipped), []);
    assert.deepEqual(await wordsOn(w, cancelled), []);
    assert.doesNotMatch(await thanks(w, shipped), /for-shipped/);
    assert.doesNotMatch(await thanks(w, cancelled), /for-cancelled/);
    assert.deepEqual(await wordsOn(w, waiting), ["for-waiting"], "an order still to be made keeps what it prints");
    assert.deepEqual(await wordsOn(w, half), ["for-half"], "so does one half shipped");
    assert.deepEqual(await wordsOn(w, other), ["for-bystander"], "another shopper's words stay");
    assert.deepEqual(await books(w), before, "no other column of a line, and no amount, changes");

    // Once the rest has been made, sending the erasure again takes the words.
    await fulfil(w, waiting);
    await fulfil(w, half);
    await erase(w, customerId);
    assert.deepEqual(await wordsOn(w, waiting), []);
    assert.deepEqual(await wordsOn(w, half), []);
    assert.deepEqual(await wordsOn(w, other), ["for-bystander"]);
  } finally { await w.done(); }
});

test("an order a provider has not yet confirmed shipping keeps its words, so a refused or cancelled shipment still has them", async () => {
  const w = await orderWorld("erasurelinesprovider");
  try {
    const email = "provider@zqr-lines.test";
    // The provider took the order but never answered (a lost acknowledgement): the fulfilment stays pending.
    const lost = await engraved(w, email, ["for-pending"]);
    const original = w.stub.createShipment.bind(w.stub);
    w.stub.createShipment = async () => { w.stub.createShipment = original; throw new Error("acknowledgment lost"); };
    assert.equal((await w.admin("POST", `/orders/${lost.number}/fulfillments`, { provider: "stub" })).status, 502);
    // The provider accepted the shipment (a label is bought) but it has not left: the fulfilment is open.
    const open = await engraved(w, email, ["for-open"]);
    const made = await fulfil(w, open, { provider: "stub" });
    assert.equal(made.fulfillment.status, "open");
    const fulfilment = async (order: Order) => (await w.t.pool.query("select id, status from base.cm__fulfillments where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows[0];
    const status = async (order: Order) => (await w.t.pool.query("select fulfillment_status from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id])).rows[0].fulfillment_status;
    assert.equal((await fulfilment(lost)).status, "pending");
    assert.deepEqual([await status(lost), await status(open)], ["fulfilled", "fulfilled"], "both orders already read fulfilled");

    await erase(w, await customerOf(w, lost));

    assert.deepEqual(await wordsOn(w, lost), ["for-pending"]);
    assert.deepEqual(await wordsOn(w, open), ["for-open"]);
    // The provider refuses the one, the shop cancels the other before it leaves: both are to be made again, with their words.
    const { id: pendingId } = await fulfilment(lost);
    await withTx(w.t.db, (tx) => cancelFulfillment(tx, w.shop.orgId, pendingId, null, new Date(), "failure"), { orgId: w.shop.orgId });
    await w.ok("POST", `/fulfillments/${made.fulfillment.id}/cancel`, { expectedVersion: (await w.ok("GET", `/fulfillments/${made.fulfillment.id}`, undefined)).fulfillment.version });
    assert.deepEqual([await status(lost), await status(open)], ["unfulfilled", "unfulfilled"]);
    assert.deepEqual(await wordsOn(w, lost), ["for-pending"]);
    assert.deepEqual(await wordsOn(w, open), ["for-open"]);
  } finally { await w.done(); }
});

test("an order line lets only a privacy erasure change it, and only its attributes, only to an empty list", async () => {
  const w = await orderWorld("erasurelinetrigger");
  try {
    const order = await engraved(w, "guard@zqr-lines.test", ["guarded"]);
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    /** Runs one update of the line in a transaction of its own, rolled back; `flag` is what cm.privacy_erasure is set to (null: never set). */
    const update = async (flag: string | null, set: string) => {
      const client = await w.t.pool.connect();
      try {
        await client.query("begin");
        if (flag !== null) await client.query("select set_config('cm.privacy_erasure', $1, true)", [flag]);
        return (await client.query(`update base.cm__order_lines set ${set} where org_id = $1 and id = $2`, [w.shop.orgId, line.id])).rowCount;
      } finally {
        await client.query("rollback");
        client.release();
      }
    };
    const clear = "attributes = '[]'::jsonb";
    for (const flag of [null, "", "off"]) await assert.rejects(update(flag, clear), /immutable_column: cm__order_lines\.attributes/, `flag ${flag}`);
    assert.equal(await update("on", clear), 1);
    await assert.rejects(update("on", `attributes = '[{"key":"engraving","value":"rewritten"}]'::jsonb`), /immutable_column: cm__order_lines\.attributes/);
    await assert.rejects(update("on", `attributes = '{}'::jsonb`), /immutable_column: cm__order_lines\.attributes/);
    const frozen: Record<string, string> = {
      org_id: "gen_random_uuid()", id: "gen_random_uuid()", order_id: "gen_random_uuid()", variant_id: "gen_random_uuid()", product_id: "gen_random_uuid()",
      product_title: "'x'", variant_title: "'x'", sku: "'x'", quantity: "quantity + 1", unit_price_minor: "unit_price_minor + 1", discount_minor: "discount_minor + 1",
      tax_minor: "tax_minor + 1", requires_shipping: "not requires_shipping",
    };
    for (const [column, value] of Object.entries(frozen)) {
      await assert.rejects(update("on", `${column} = ${value}`), new RegExp(`immutable_column: cm__order_lines\\.${column}`), column);
      await assert.rejects(update("on", `${clear}, ${column} = ${value}`), new RegExp(`immutable_column: cm__order_lines\\.${column}`), `${column} beside the words`);
    }
    // What 0001 left open stays open, with and without the flag: an order edit writes it.
    for (const flag of [null, "on"]) assert.equal(await update(flag, "edited_quantity = 0"), 1);
  } finally { await w.done(); }
});
