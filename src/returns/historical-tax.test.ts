import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { stripePort, STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

describe("return credits for order lines written before tax snapshots", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("oldtax"); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  async function replayMigration() {
    const db = new URL("../../db/", import.meta.url);
    for (const f of readdirSync(db).filter(f => /^072[4-7]_/.test(f)).sort()) {
      // As the runner loads a file: a `-- migrate: no-transaction` file a statement at a time (0725 to 0727 are such files).
      const c = await w.t.pool.connect();
      try { await runMigrationFile(c, readFileSync(new URL(f, db), "utf8")); } finally { c.release(); }
    }
  }

  async function draft(items: { title: string; quantity: number; priceMinor: number }[], tax: number) {
    const { draftOrder } = await w.ok("POST", "/draft-orders", { lines: items, email: "old@shop.test" }, 201);
    const { order } = await w.ok("POST", `/draft-orders/${draftOrder.id}/complete`, { expectedVersion: draftOrder.version, paymentPending: true }, 201);
    await w.ok("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
    // Pre-deployment orders retained the draft calculation and order-level tax; their immutable lines carried zero.
    await w.t.pool.query("update base.cm__orders set tax_minor=$3, total_minor=total_minor+$3, captured_minor=captured_minor+$3, tax_calculation_id='old_calc', tax_transaction_id='old_sale' where org_id=$1 and id=$2", [w.shop.orgId, order.id, tax]);
    await w.t.pool.query("update base.cm__order_lines set tax_recovery_state=null where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    return { order, lines: (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2 order by product_title", [w.shop.orgId, order.id])).rows };
  }

  async function receivedCredit(orderId: string, lineId: string) {
    const { return: ret } = await w.ok("POST", `/orders/${orderId}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1 }] }, 201);
    const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    return (await w.ok("GET", `/returns/${ret.id}`, undefined)).refund.refundableMinor;
  }

  test("a single automatic Checkout line with 100 paid tax and free shipping returns 1100", async () => {
    await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 100 });
    assert.equal(order.shippingMinor, 0n);
    const { rows } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    assert.equal(await receivedCredit(order.id, rows[0].id), "1100");
  });

  test("automatic Checkout with only a combined tax figure requires a breakdown before returning one of two items", async () => {
    await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax' where org_id=$1", [w.shop.orgId]);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }, { variant: w.shop.A, quantity: 1 }], { tax: 400 });
    const { rows } = await w.t.pool.query("select id,variant_id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const blocked = await w.admin("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: rows[0].id, quantity: 1 }] });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.userErrors[0].code, "TAX_RECONCILIATION_REQUIRED");
    const session = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${rows[0].id}/quantity`, { quantity: 0 });
    const commit = await w.admin("POST", `/edit-sessions/${session.id}/commit`, {});
    assert.equal(commit.status, 409);
    assert.equal(commit.json.userErrors[0].code, "TAX_RECALCULATION_REQUIRED");
    await w.ok("POST", `/edit-sessions/${session.id}/discard`, {});
    w.stripe.historicalTaxes.set(order.stripeCheckoutSessionId!, [
      { reference: w.shop.B.id, quantity: 1, amount: 1000, tax: 0, behavior: "exclusive" },
      { reference: w.shop.A.id, quantity: 1, amount: 2000, tax: 400, behavior: "exclusive" },
    ]);
    assert.deepEqual(await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId), { recovered: 2, review: 0, failed: 0 });
    assert.equal(await receivedCredit(order.id, rows.find(line => line.variant_id === w.shop.B.id)!.id), "1000");
    assert.equal(await receivedCredit(order.id, rows.find(line => line.variant_id === w.shop.A.id)!.id), "2400");
    await w.t.pool.query("update base.cm__shops set tax_mode='none', flat_shipping_minor=500 where org_id=$1", [w.shop.orgId]);
  });

  test("a pre-snapshot original line uses the stored paid shipping tax", async () => {
    await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=500 where org_id=$1", [w.shop.orgId]);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 175, shippingTax: 175 });
    // Recreate the old immutable zero line and its actual receipt: 100 tax on merchandise, 75 on shipping.
    const { rows } = await w.t.pool.query("update base.cm__order_lines set tax_recovery_state=null where org_id=$1 and order_id=$2 returning id, tax_minor", [w.shop.orgId, order.id]);
    assert.equal(rows[0].tax_minor, "0");
    await w.t.pool.query(`update base.cm__provider_events set payload=jsonb_set(payload, '{data,object,shipping_cost,amount_tax}', '75')
      where org_id=$1 and payload #>> '{data,object,id}'=$2`, [w.shop.orgId, order.stripeCheckoutSessionId]);
    // The order stores the same receipt's shipping tax, as the checkout writer took both from one quote.
    await w.t.pool.query("update base.cm__orders set shipping_tax_minor=75 where org_id=$1 and id=$2", [w.shop.orgId, order.id]);
    await replayMigration();
    assert.equal(await receivedCredit(order.id, rows[0].id), "1100");
    await w.t.pool.query("update base.cm__shops set tax_mode='none' where org_id=$1", [w.shop.orgId]);
  });

  test("a historical 1000 draft line with 100 paid tax yields 1100", async () => {
    const { order, lines } = await draft([{ title: "Original", quantity: 1, priceMinor: 1000 }], 100);
    await replayMigration();
    await replayMigration();
    assert.equal(await receivedCredit(order.id, lines[0].id), "1100");
  });

  test("a historical paid edit's sole added line carries the recorded 100 tax", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const id = randomUUID(), editId = randomUUID();
    await w.t.pool.query(`insert into base.cm__order_edits (org_id,id,order_id,actor,changes,price_difference_minor,tax_difference_minor,tax_collection_calculation_id,tax_transaction_id,tax_recorded_minor,paid_minor) values ($1,$2,$3,'staff',$4,1100,100,'old_edit_calc','old_edit_sale',1100,1100)`,
      [w.shop.orgId, editId, order.id, JSON.stringify([{ op: "add", lineId: id, unitPriceMinor: "1000", fromQuantity: 0, toQuantity: 1 }])]);
    await w.t.pool.query("insert into base.cm__order_lines (org_id,id,order_id,product_title,variant_title,quantity,unit_price_minor,added_by_edit_id) values ($1,$2,$3,'Engraving','',1,1000,$4)", [w.shop.orgId, id, order.id, editId]);
    await replayMigration();
    assert.equal(await receivedCredit(order.id, id), "1100");
  });
  test("a historical draft with different line rates waits for its original Stripe breakdown", async () => {
    const { order, lines } = await draft([{ title: "A", quantity: 1, priceMinor: 1000 }, { title: "B", quantity: 1, priceMinor: 1000 }], 300);
    await replayMigration();
    const pending = await w.admin("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: lines[0].id, quantity: 1 }] });
    assert.equal(pending.status, 409);
    assert.equal(pending.json.userErrors[0].code, "TAX_RECONCILIATION_REQUIRED");
    w.stripe.historicalTaxes.set("old_sale", [
      { reference: "line-0", quantity: 1, amount: 1000, tax: 100, behavior: "exclusive" },
      { reference: "line-1", quantity: 1, amount: 1000, tax: 200, behavior: "exclusive" },
    ]);
    assert.deepEqual(await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId), { recovered: 2, review: 0, failed: 0 });
    assert.deepEqual(await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId), { recovered: 0, review: 0, failed: 0 });
    assert.equal(await receivedCredit(order.id, lines[0].id), "1100");
    assert.equal(await receivedCredit(order.id, lines[1].id), "1200");
  });

  test("ambiguous duplicate draft items remain flagged for reconciliation", async () => {
    const { order, lines } = await draft([{ title: "Same", quantity: 1, priceMinor: 1000 }, { title: "Same", quantity: 1, priceMinor: 1000 }], 300);
    await replayMigration();
    assert.deepEqual(await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId), { recovered: 0, review: 2, failed: 0 });
    const blocked = await w.admin("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: lines[0].id, quantity: 1 }] });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.userErrors[0].code, "TAX_RECONCILIATION_REQUIRED");
  });

  // The old writer, still serving after 0727 ran, completes a taxed draft: its line has no recovery state (NULL), zero tax and no recovered tax.
  test("a draft line the old writer completed after 0727 is pending until the sweep: its return is refused and its refund shares the order's tax", async () => {
    await replayMigration();
    const { order, lines } = await draft([{ title: "A", quantity: 1, priceMinor: 1000 }, { title: "B", quantity: 1, priceMinor: 1000 }], 300);
    const blocked = await w.admin("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: lines[0].id, quantity: 1 }] });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.userErrors[0].code, "TAX_RECONCILIATION_REQUIRED");
    const suggested = await w.admin("POST", `/orders/${order.number}/refunds/suggest`, { refundLineItems: [{ lineItemId: lines[0].id, quantity: 1, restockType: "NO_RESTOCK" }] });
    assert.equal(suggested.json.suggestedRefund.amountMinor, "1150", JSON.stringify(suggested.json));
  });

  test("one sweep recovers the tax of a single-line draft the old writer completed after 0727: both drafts' returns offer 1100", async () => {
    const before = await draft([{ title: "Before", quantity: 1, priceMinor: 1000 }], 100);
    await replayMigration();
    const rolling = await draft([{ title: "Rolling", quantity: 1, priceMinor: 1000 }], 100);
    assert.equal((await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId)).failed, 0);
    for (const x of [before, rolling]) {
      const { return: ret } = await w.ok("POST", `/orders/${x.order.id}/returns`, { returnLineItems: [{ lineItemId: x.lines[0].id, quantity: 1 }] }, 201);
      const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
      await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
      assert.equal((await w.ok("GET", `/returns/${ret.id}`, undefined)).refund.refundableMinor, "1100", `order #${x.order.number}`);
    }
  });

});


test("the Stripe history reader retrieves all lines of the saved calculation or sale", async () => {
  const requested: string[] = [];
  const stripe = stripePort("unused", { fetch: async input => {
    const url = new URL(String(input));
    requested.push(url.pathname);
    if (url.pathname.startsWith("/v1/checkout/")) {
      assert.equal(url.searchParams.get("expand[0]"), "data.price.product");
      return Response.json({ object: "list", has_more: false, data: [{ id: "paid", quantity: 1, amount_subtotal: 1000, amount_discount: 50,
        amount_tax: 95, price: { tax_behavior: "exclusive", product: { metadata: { variant_id: "A" } } } }] });
    }
    const next = url.searchParams.get("starting_after") === "item-a";
    return Response.json({ object: "list", has_more: !next, url: url.pathname, data: [{
      id: next ? "item-b" : "item-a", reference: next ? "B" : "A", quantity: 1, amount: 1000, amount_tax: next ? 200 : 100, tax_behavior: "exclusive",
    }] });
  } });
  for (const kind of ["calculation", "transaction"] as const) {
    const result = await stripe.historicalTaxLines({ kind, id: "saved" }, STRIPE_CLIENT_CALL);
    assert.deepEqual(result.map(line => [line.reference, line.amount, line.tax]), [["A", 1000, 100], ["B", 1000, 200]]);
  }
  assert.deepEqual(await stripe.historicalTaxLines({ kind: "checkout", id: "session" }, STRIPE_CLIENT_CALL),
    [{ reference: "A", quantity: 1, amount: 950, tax: 95, behavior: "exclusive" }]);
  assert.equal(requested.pop(), "/v1/checkout/sessions/session/line_items");
  assert.deepEqual(requested, ["calculations", "calculations", "transactions", "transactions"].map(kind => `/v1/tax/${kind}/saved/line_items`));
});
