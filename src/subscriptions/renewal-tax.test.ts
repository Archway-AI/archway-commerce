import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { runMigrationFile } from "../db/migration-sql.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { eq } from "drizzle-orm";
import { chargeObject, stripeEvent, STRIPE_CREATED } from "../checkout/test-support.ts";
import { reverseRefundTax, sweepStripeTax } from "../checkout/tax-sale.ts";
import { orderLines, orders, shops, sellingPlans } from "../db/schema.ts";
import { renewalLineTaxes, renewalShippingTax } from "./invoice-tax.ts";
import { withTx } from "../db/client.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world, type World } from "./test-support.ts";

describe("tax on the paid renewal invoice", () => {
  let w: World;
  let checkoutId: string;
  before(async () => {
    w = await world("renewtax", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }]);
    const started = await startCheckout(w, cart);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);
    checkoutId = started.checkout.id;
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
  });
  after(async () => { await settleBackgroundEmails(); await w.t.drop(); });

  async function renewal(id: string, detailed: boolean, hasMore = false) {
    const invoice = invoiceObject(w, checkoutId, { id, total: 2034, tax: 234 });
    const event = stripeEvent("invoice.paid", {
      ...invoice,
      ...(detailed ? { lines: { has_more: hasMore, data: [{ id: `il_${id}`, amount: 1800, quantity: 2, taxes: [{ amount: 234, tax_behavior: "exclusive" }] }] } } : {}),
    });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, id));
    const [line] = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
    return { order, line };
  }

  test("removing one of two 900 units with 234 invoice tax offers 1017", async () => {
    const { order, line } = await renewal("in_edit_tax", true);
    const session = await (await w.admin(`/orders/${order.id}/edit-sessions`)).json();
    const path = `/edit-sessions/${session.calculatedOrder.id}`;
    assert.equal((await w.admin(`${path}/line-items/${line.id}/quantity`, { quantity: 1 }, "PUT")).status, 200);
    const commit = await w.admin(`${path}/commit`);
    assert.equal(commit.status, 201);
    const result = await commit.json();
    assert.equal(result.refundOffer.amountMinor, "1017");
    assert.equal(result.orderEdit.taxDifferenceMinor, "-117");
    assert.equal(line.taxReference, "il_in_edit_tax");
  });

  test("the 1017 credit refunded on the invoice's charge is left to Stripe Tax: nothing reversed, no flag", async () => {
    // Stripe lowers an invoice's tax when its payment is refunded (docs.stripe.com/tax/invoicing/refunds).
    const { order, line } = await renewal("in_refund_tax", true);
    const session = await (await w.admin(`/orders/${order.id}/edit-sessions`)).json();
    const path = `/edit-sessions/${session.calculatedOrder.id}`;
    assert.equal((await w.admin(`${path}/line-items/${line.id}/quantity`, { quantity: 1 }, "PUT")).status, 200);
    assert.equal((await (await w.admin(`${path}/commit`)).json()).refundOffer.amountMinor, "1017");
    const reversals = w.stripe.taxReversals.length;
    const refunded = await w.admin(`/orders/${order.id}/refunds`, { amountMinor: 1017, reason: "Order edit" });
    assert.equal(refunded.status, 201, await refunded.clone().text());
    const call = w.stripe.refundCalls.at(-1)!;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: call.params.payment_intent as string, orgId: w.shop.orgId,
      amountRefunded: 1017, refunds: [{ id: call.id, amount: 1017, reason: "requested_by_customer", created: STRIPE_CREATED + 700, metadata: call.params.metadata as Record<string, string> }] })))).status, 200);
    await reverseRefundTax(w.t.db, w.stripe, w.shop.orgId, order.id);
    await sweepStripeTax(w.t.db, w.stripe, w.shop.orgId);
    assert.equal(w.stripe.taxReversals.length, reversals);
    const [after] = await w.t.db.select({ attention: orders.attentionReason }).from(orders).where(eq(orders.id, order.id));
    assert.equal(after.attention, null);
  });

  test("replaying historical recovery keeps exact credits and leaves unresolved invoices in review", async () => {
    // Recreate the data and index as they stood on 0727. The paid receipts outlived the immutable zero lines.
    await w.t.pool.query("drop index if exists base.cm__billing_attempts_renewal_invoice");
    const fixtures = [
      { id: "in_old_null", state: null, tax: null, detailed: true },
      { id: "in_old_review", state: "review", tax: null, detailed: true },
      { id: "in_old_known", state: "known", tax: 234n, detailed: true },
      { id: "in_old_unknown", state: "review", tax: null, detailed: false },
      { id: "in_old_known_only", state: "known", tax: 234n, detailed: false },
    ] as const;
    for (const f of fixtures) {
      // The writer of 0727 stored a renewal line of a paged invoice with no tax. A delivery now reads the rest of the lines from Stripe: here Stripe
      // answers with a line whose tax is included in its price, which matches no tax-exclusive line, so the row is stored as it was then.
      w.stripe.invoiceLines.set(f.id, [{ id: `il_${f.id}`, amount: 1800, quantity: 2, tax_amounts: [{ amount: 234, inclusive: true }] }]);
      const { line } = await renewal(f.id, true, true);
      assert.equal(line.taxMinor, 0n);
      if (f.detailed) {
        // The stored event as the old writer kept it, its one tax-exclusive line, now known to be the whole list.
        const lines = { has_more: false, data: [{ id: `il_${f.id}`, amount: 1800, quantity: 2, taxes: [{ amount: 234, tax_behavior: "exclusive" }] }] };
        await w.t.pool.query(`update base.cm__provider_events set payload=jsonb_set(payload,'{data,object,lines}',$3::jsonb)
          where org_id=$1 and type='invoice.paid' and payload #>> '{data,object,id}'=$2`, [w.shop.orgId, f.id, JSON.stringify(lines)]);
      } else if (f.state === "known") {
        await w.t.pool.query(`update base.cm__provider_events set payload='{}'
          where org_id=$1 and type='invoice.paid' and payload #>> '{data,object,id}'=$2`, [w.shop.orgId, f.id]);
      }
      await w.t.db.update(orderLines).set({ taxReference: null, taxRecoveryState: f.state, editedTaxMinor: f.tax }).where(eq(orderLines.id, line.id));
    }
    const migration = readFileSync(new URL("../../db/0728_renewal_tax_recovery.sql", import.meta.url), "utf8");
    for (let pass = 0; pass < 2; pass++) {
      // As the runner loads it: 0728 is a `-- migrate: no-transaction` file, run a statement at a time.
      const c = await w.t.pool.connect();
      try { await runMigrationFile(c, migration); } finally { c.release(); }
      if (!pass) await recoverHistoricalLineTaxes(w.t.db, w.stripe, w.shop.orgId);
      for (const f of fixtures) {
        const [order] = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, f.id));
        const [line] = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
        assert.deepEqual([line.taxMinor, line.editedTaxMinor, line.taxReference, line.taxRecoveryState],
          [0n, f.detailed ? 234n : f.tax, f.detailed ? `il_${f.id}` : null, f.detailed ? "known" : f.state], f.id);
      }
    }
  });

  test("an erased subscriber's paid renewal keeps the tax breakdown historical recovery reads, and none of their words", async () => {
    // A renewal line the old writer stored with no tax: its tax is recovered later from the stored invoice.paid event (src/tax/historical-line-tax.ts).
    const id = "in_erased_tax";
    w.stripe.invoiceLines.set(id, [{ id: `il_${id}`, amount: 1800, quantity: 2, tax_amounts: [{ amount: 234, inclusive: true }] }]);
    const { order, line } = await renewal(id, true, true);
    assert.equal(line.taxMinor, 0n);
    const lines = { has_more: false, data: [{ id: `il_${id}`, amount: 1800, quantity: 2, description: "1 × PIIWORDS (at $9.00 / week)", metadata: { note: "PIIWORDS" },
      taxes: [{ amount: 234, tax_behavior: "exclusive", taxable_amount: 1800, tax_rate_details: { display_name: "PIIWORDS" } }] }] };
    await w.t.pool.query(`update base.cm__provider_events set payload=jsonb_set(jsonb_set(payload,'{data,object,lines}',$3::jsonb),'{data,object,customer_name}','"PIIWORDS Name"')
      where org_id=$1 and type='invoice.paid' and payload #>> '{data,object,id}'=$2`, [w.shop.orgId, id, JSON.stringify(lines)]);
    await w.t.db.update(orderLines).set({ taxReference: null, taxRecoveryState: "pending", editedTaxMinor: null }).where(eq(orderLines.id, line.id));
    const { rows: [{ customer_id: customerId }] } = await w.t.pool.query("select customer_id from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id]);

    await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, String(customerId), { by: "mike", reason: "test" }, true, new Date()), { orgId: w.shop.orgId });

    const { rows: [{ payload }] } = await w.t.pool.query("select payload from base.cm__provider_events where org_id = $1 and type = 'invoice.paid' and payload #>> '{data,object,id}' = $2", [w.shop.orgId, id]);
    assert.equal(payload.redacted, true, "the erasure stripped the event");
    assert.doesNotMatch(JSON.stringify(payload), /PIIWORDS|description|metadata/);
    await recoverHistoricalLineTaxes(w.t.db, w.stripe, w.shop.orgId);
    const [after] = await w.t.db.select().from(orderLines).where(eq(orderLines.id, line.id));
    assert.deepEqual([after.editedTaxMinor, after.taxReference, after.taxRecoveryState], [234n, `il_${id}`, "known"]);
  });

  // A line awaits its tax when it is pending, or when it has no state yet and the sweep will mark it pending (orders/state.ts unsetLineTaxOwed).
  for (const [id, state] of [["in_erased_names", "pending"], ["in_erased_names_unset", null]] as const) test(`an erased subscriber's renewal keeps its lines' catalogue titles while a line awaits its tax (${state ?? "no state yet"}), so two lines of one amount are told apart`, async () => {
    // Two catalogue lines of the same amount and quantity with different tax: only the invoice lines' names say which tax is whose (invoice-tax.ts nameOf).
    // Stored as the old writer stored it: the line carries no tax (an inclusive entry is not itemized), the stored event is then given both lines.
    w.stripe.invoiceLines.set(id, [{ id: `il_${id}`, amount: 1800, quantity: 2, tax_amounts: [{ amount: 234, inclusive: true }] }]);
    const { order, line } = await renewal(id, true, true);
    assert.equal(line.taxMinor, 0n);
    const { rows: [checkout] } = await w.t.pool.query("select lines from base.cm__checkouts where org_id = $1 and id = $2", [w.shop.orgId, order.checkoutId]);
    const [mine] = checkout.lines as { productTitle: string; variantId: string }[];
    const twin = { ...mine, lineId: "twin", variantId: crypto.randomUUID(), productTitle: "Twin Tea" };
    const stored = async () => (await w.t.pool.query("select payload from base.cm__provider_events where org_id = $1 and type = 'invoice.paid' and payload #>> '{data,object,id}' = $2", [w.shop.orgId, id])).rows[0].payload;
    const erase = async () => {
      const { rows: [{ customer_id: customerId }] } = await w.t.pool.query("select customer_id from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
      await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, String(customerId), { by: "mike", reason: "test" }, true, new Date()), { orgId: w.shop.orgId });
    };
    // The renewal's own checkout bills both lines.
    await w.t.pool.query("update base.cm__checkouts set lines = $3::jsonb, subtotal_minor = 3600, tax_minor = 334, total_minor = 3934 where org_id = $1 and id = $2",
      [w.shop.orgId, order.checkoutId, JSON.stringify([mine, twin])]);
    const item = (title: string, tax: number) => ({ id: `il_${id}_${tax}`, amount: 1800, quantity: 2, description: `2 × ${title} (at $9.00 / week)`, metadata: { note: "PIIWORDS" },
      taxes: [{ amount: tax, tax_behavior: "exclusive" }] });
    // The twin is listed first: by amount alone, the first invoice line would be taken for this order's line.
    const lines = { has_more: false, data: [item("Twin Tea", 100), item(mine.productTitle, 234)] };
    await w.t.pool.query(`update base.cm__provider_events set payload = payload || jsonb_build_object('data', jsonb_build_object('object', payload #> '{data,object}'
      || jsonb_build_object('lines', $3::jsonb, 'total', 3934, 'amount_paid', 3934, 'total_taxes', '[{"amount": 334}]'::jsonb)))
      where org_id = $1 and type = 'invoice.paid' and payload #>> '{data,object,id}' = $2`, [w.shop.orgId, id, JSON.stringify(lines)]);
    await w.t.db.update(orderLines).set({ taxReference: null, taxRecoveryState: state, editedTaxMinor: null }).where(eq(orderLines.id, line.id));

    await erase();

    const kept = await stored();
    assert.equal(kept.redacted, true, "the erasure stripped the event");
    await recoverHistoricalLineTaxes(w.t.db, w.stripe, w.shop.orgId);
    const [after] = await w.t.db.select().from(orderLines).where(eq(orderLines.id, line.id));
    assert.deepEqual([after.editedTaxMinor, after.taxReference, after.taxRecoveryState], [234n, `il_${id}_234`, "known"]);
    assert.deepEqual(kept.data.object.lines.data.map((l: { description?: string }) => l.description), ["Twin Tea", mine.productTitle], "each line keeps its catalogue title, nothing more");
    assert.doesNotMatch(JSON.stringify(kept), /PIIWORDS|metadata|\$9\.00/);

    // No line of the order awaits its tax now: the erasure sent again takes the titles too.
    await erase();
    assert.doesNotMatch(JSON.stringify(await stored()), /description|Twin Tea/);
  });

  test("a single merchandise line with no shipping retains its unitemized renewal tax for a return", async () => {
    const { order, line } = await renewal("in_return_tax", false);
    const requested = await w.admin(`/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] });
    assert.equal(requested.status, 201);
    const ret = (await requested.json()).return;
    const approved = (await (await w.admin(`/returns/${ret.id}/approve`)).json()).return;
    const received = await w.admin(`/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    assert.equal(received.status, 200);
    const detail = await (await w.admin(`/returns/${ret.id}`, {}, "GET")).json();
    assert.equal(detail.refund.refundableMinor, "1017");
  });
});

test("a reordered invoice keeps each line's own rate and excludes shipping tax", () => {
  const lines = [{ unitMinor: "900", quantity: 2 }, { unitMinor: "1800", quantity: 1 }];
  const invoice = {
    total: 4454, total_taxes: [{ amount: 354 }], shipping_cost: { amount_subtotal: 500, amount_tax: 30 },
    lines: { data: [
      { id: "il_one", amount: 1800, quantity: 1, taxes: [{ amount: 90, tax_behavior: "exclusive" }] },
      { id: "il_two", amount: 1800, quantity: 2, tax_amounts: [{ amount: 234, inclusive: false }] },
    ] },
  };
  assert.deepEqual(renewalLineTaxes(lines, 500n, invoice), [
    { taxMinor: 234n, reference: "il_two" }, { taxMinor: 90n, reference: "il_one" },
  ]);
  assert.deepEqual(renewalLineTaxes([lines[1], lines[1]], 500n, invoice), [null, null]);
});

// Codex SUBREV1 P2 1: one CAD 9.00 item and CAD 9.00 recurring shipping, each with exclusive tax. Shipping is an invoice line of its own, so the
// item and the shipping have the same amount and quantity. Both line orders.
test("an item and recurring shipping at the same price and the same tax each keep their tax, in either line order", () => {
  const lines = [{ unitMinor: "900", quantity: 1, productTitle: "Coffee" }];
  const item = { id: "il_item", amount: 900, quantity: 1, description: "1 × Coffee (at $9.00 / week)", taxes: [{ amount: 117, tax_behavior: "exclusive" }] };
  const ship = { id: "il_ship", amount: 900, quantity: 1, description: "1 × Standard (at $9.00 / week)", taxes: [{ amount: 117, tax_behavior: "exclusive" }] };
  for (const data of [[item, ship], [ship, item]]) {
    const invoice = { total: 2034, total_taxes: [{ amount: 234 }], lines: { data } };
    const [receipt] = renewalLineTaxes(lines, 900n, invoice, "Standard");
    assert.equal(receipt?.taxMinor, 117n);
    assert.equal(renewalShippingTax(lines, 900n, invoice, "Standard"), 117n);
    // Without descriptions the two lines are interchangeable: the same amount, quantity and tax, so either split is the same money.
    const bare = { ...invoice, lines: { data: data.map(({ description: _, ...l }) => l) } };
    assert.equal(renewalLineTaxes(lines, 900n, bare)[0]?.taxMinor, 117n);
    assert.equal(renewalShippingTax(lines, 900n, bare), 117n);
  }
});

test("an item and recurring shipping at the same price but a different tax are told apart by the invoice line's name, in either line order", () => {
  const lines = [{ unitMinor: "900", quantity: 1, productTitle: "Coffee" }];
  const item = { id: "il_item", amount: 900, quantity: 1, description: "1 × Coffee (at $9.00 / week)", taxes: [{ amount: 117, tax_behavior: "exclusive" }] };
  const ship = { id: "il_ship", amount: 900, quantity: 1, description: "1 × Standard (at $9.00 / week)", taxes: [{ amount: 45, tax_behavior: "exclusive" }] };
  for (const data of [[item, ship], [ship, item]]) {
    const invoice = { total: 1962, total_taxes: [{ amount: 162 }], lines: { data } };
    assert.deepEqual(renewalLineTaxes(lines, 900n, invoice, "Standard"), [{ taxMinor: 117n, reference: "il_item" }]);
    assert.equal(renewalShippingTax(lines, 900n, invoice, "Standard"), 45n);
    // Without a name to tell them apart, the split is unknown: a person reviews it.
    const bare = { ...invoice, lines: { data: data.map(({ description: _, ...l }) => l) } };
    assert.deepEqual([renewalLineTaxes(lines, 900n, bare)[0], renewalShippingTax(lines, 900n, bare)], [null, null]);
  }
});

// Codex SUBREV2 P2 2: two Tee lines at 9.00 (1.17 tax each) and shipping named "Standard shipping" at 9.00 (0.45 tax). The uniquely named shipping
// line is matched first; the two Tee lines are interchangeable (same tax). Then a product whose name starts with the method's name.
test("a uniquely named line is matched before its equal-priced peers, and a name is matched whole", () => {
  const line = (id: string, name: string, tax: number) => ({ id, amount: 900, quantity: 1, description: `1 × ${name} (at $9.00 / week)`, taxes: [{ amount: tax, tax_behavior: "exclusive" }] });
  const tee = { unitMinor: "900", quantity: 1, productTitle: "Tee" };
  for (const data of [[line("il_a", "Tee", 117), line("il_b", "Tee", 117), line("il_s", "Standard shipping", 45)], [line("il_s", "Standard shipping", 45), line("il_a", "Tee", 117), line("il_b", "Tee", 117)]]) {
    const invoice = { total: 2979, total_taxes: [{ amount: 279 }], lines: { data } };
    assert.equal(renewalShippingTax([tee, tee], 900n, invoice, "Standard shipping"), 45n);
    assert.deepEqual(renewalLineTaxes([tee, tee], 900n, invoice, "Standard shipping").map((r) => r?.taxMinor), [117n, 117n]);
  }
  // The one-Tee control.
  const one = { total: 1962, total_taxes: [{ amount: 162 }], lines: { data: [line("il_a", "Tee", 117), line("il_s", "Standard shipping", 45)] } };
  assert.equal(renewalShippingTax([tee], 900n, one, "Standard shipping"), 45n);
  // "Standard shipping (print)" is a product; "Standard shipping" is the method. Each name is matched whole, not as the start of another.
  const print = { unitMinor: "900", quantity: 1, productTitle: "Standard shipping (print)" };
  for (const data of [[line("il_p", "Standard shipping (print)", 117), line("il_s", "Standard shipping", 45)], [line("il_s", "Standard shipping", 45), line("il_p", "Standard shipping (print)", 117)]]) {
    const invoice = { total: 1962, total_taxes: [{ amount: 162 }], lines: { data } };
    assert.equal(renewalShippingTax([print], 900n, invoice, "Standard shipping"), 45n);
    assert.deepEqual(renewalLineTaxes([print], 900n, invoice, "Standard shipping"), [{ taxMinor: 117n, reference: "il_p" }]);
  }
});

// A name is the whole title: "Shirt" does not name the line "1 × Shirt (large) (at …)". Here the Shirt's own invoice line carries no name, so only
// the whole-name rule keeps the large shirt's line, and its tax, from being taken as the Shirt's.
test("a title that starts a longer name does not take that line", () => {
  const shirt = { unitMinor: "900", quantity: 1, productTitle: "Shirt" };
  const large = { unitMinor: "900", quantity: 1, productTitle: "Shirt (large)" };
  const invoice = { total: 1962, total_taxes: [{ amount: 162 }], lines: { data: [
    { id: "il_large", amount: 900, quantity: 1, description: "1 × Shirt (large) (at $9.00 / week)", taxes: [{ amount: 117, tax_behavior: "exclusive" }] },
    { id: "il_shirt", amount: 900, quantity: 1, taxes: [{ amount: 45, tax_behavior: "exclusive" }] },
  ] } };
  assert.deepEqual(renewalLineTaxes([shirt, large], 0n, invoice), [{ taxMinor: 45n, reference: "il_shirt" }, { taxMinor: 117n, reference: "il_large" }]);
});
