// P1-4: tax-liability report computes true taxable sales basis from line-level tax treatment,
// taxed shipping, signed refund line adjustments, and signed order edit adjustments.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { startCheckout, type SnapshotLine } from "../checkout/start.ts";
import { deliver, fakeDeps, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, orderLines, orders, shops, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { parseCsvRecords } from "../importer/csv.ts";
import { editOrder } from "../orders/edit.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { taxLiability, parseRange } from "./reports.ts";

const ADDRESS = { address1: "1 King St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6" };

describe("tax liability report: accurate taxable sales basis (P1-4)", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("taxliab", { stockA: 100 });
    const { orgId } = w.shop;
    await w.db.update(shops).set({ taxMode: "stripe_tax", ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
    w.stripe.taxRateBps = 1000; // 10%
    // A = $40 taxable (qty 2 = $80), B = $20 exempt (taxable = false).
    await w.db.update(variants).set({ priceMinor: 4000n, taxable: true, requiresShipping: false })
      .where(and(eq(variants.orgId, orgId), eq(variants.id, w.shop.A.id)));
    await w.db.update(variants).set({ priceMinor: 2000n, taxable: false, requiresShipping: false })
      .where(and(eq(variants.orgId, orgId), eq(variants.id, w.shop.B.id)));
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const report = () => withOrg(w.shop.orgId, () => taxLiability(w.db, w.shop.orgId, parseRange(() => undefined, "UTC")));

  test("mixed taxable/exempt order -> exempt refund -> partial taxable refund -> taxable edit -> exempt edit", async () => {
    const { orgId } = w.shop;
    // Issue a $10 gift card so quoteTender runs Stripe Tax calculation with exact per-line taxes.
    await withTx(w.db, (tx) => issueGiftCard(tx, orgId, {
      initialMinor: 1000, currency: "CAD", codeSha256: codeHash("TAXLIAB000000001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));

    // Place order: 2 x $40 taxable ($80, tax $8) + 1 x $20 exempt ($20, tax $0), $0 shipping.
    const made = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [
          { merchandiseId: w.shop.A.gid, quantity: 2 },
          { merchandiseId: w.shop.B.gid, quantity: 1 },
        ],
        giftCardCodes: ["TAXL-IAB0-0000-0001"],
        buyerIdentity: { email: "audit@example.com", deliveryAddressPreferences: [{ deliveryAddress: ADDRESS }] },
      },
    });
    assert.deepEqual(made.userErrors, []);
    const started = await withOrg(orgId, () => startCheckout(w.db, { ...fakeDeps(w.stripe), stripe: w.stripe }, made.cart!.credentials.token, made.cart!.credentials.key));
    assert.equal(started.kind, "page");
    const [ck] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started.checkout.checkoutId)));
    const completed = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: ck.id, orgId, sessionId: ck.stripeSessionId!,
      amountTotal: Number(ck.totalMinor! - ck.giftCardMinor), paymentIntent: "pi_taxliab_1", email: "audit@example.com",
    }));
    assert.equal((await deliver(w.app, orgId, completed)).status, 200);

    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, ck.id)));
    const lines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    const lineA = lines.find((l) => l.variantId === w.shop.A.id)!;
    const lineB = lines.find((l) => l.variantId === w.shop.B.id)!;
    assert.equal(lineA.taxMinor, 800n);
    assert.equal(lineB.taxMinor, 0n);

    // 1. After placement: grossSales = $100, taxableSales = $80 (NOT $100!), tax = $8, rate = 10.00% (1000 bps).
    let rep = await report();
    assert.equal(rep.rows.length, 1);
    assert.equal(rep.rows[0].grossSalesMinor, 10000);
    assert.equal(rep.rows[0].taxableSalesMinor, 8000);
    assert.equal(rep.rows[0].grossTaxMinor, 800);
    assert.equal(rep.rows[0].refundedTaxMinor, 0);
    assert.equal(rep.rows[0].netTaxLiabilityMinor, 800);
    assert.equal(rep.rows[0].effectiveRateBps, 1000);

    // 2. Refund the $20 exempt line: taxableSales stays $80, tax stays $8, rate stays 10.00%.
    await w.ok("POST", `/orders/${order.id}/refunds`, {
      refundLineItems: [{ lineItemId: lineB.id, quantity: 1 }],
      reason: "Refund exempt line",
    }, 201);
    rep = await report();
    assert.equal(rep.rows[0].taxableSalesMinor, 8000);
    assert.equal(rep.rows[0].refundedTaxMinor, 0);
    assert.equal(rep.rows[0].netTaxLiabilityMinor, 800);
    assert.equal(rep.rows[0].effectiveRateBps, 1000);

    // 3. Partial refund of 1 unit ($40) of the taxable line ($4 tax refunded): taxableSales = $40, tax = $4, rate = 10.00%.
    await w.ok("POST", `/orders/${order.id}/refunds`, {
      refundLineItems: [{ lineItemId: lineA.id, quantity: 1 }],
      reason: "Partial refund taxable line",
    }, 201);
    rep = await report();
    assert.equal(rep.rows[0].taxableSalesMinor, 4000);
    assert.equal(rep.rows[0].refundedTaxMinor, 400);
    assert.equal(rep.rows[0].netTaxLiabilityMinor, 400);
    assert.equal(rep.rows[0].effectiveRateBps, 1000);

    // 4. Separate order for edits (since item refunds fence order edits): add $40 taxable (+$4 tax), then add $20 exempt (+$0 tax).
    const order2 = await w.place([{ variant: w.shop.A, quantity: 1 }], { tax: 400, shippingTax: 0 });
    await w.db.update(orderLines).set({ taxMinor: 400n, taxRecoveryState: "known" })
      .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order2.id)));
    // Before edits: order 1 ($40 taxable / $4 tax) + order 2 ($40 taxable / $4 tax) = $80 taxable / $8 tax.
    rep = await report();
    assert.equal(rep.totals[0].taxableSalesMinor, 8000);
    assert.equal(rep.totals[0].netTaxLiabilityMinor, 800);
    assert.equal(rep.totals[0].effectiveRateBps, 1000);

    // Edit adding 1 x $40 taxable (+$4 tax) -> taxableSales becomes $120, netTax becomes $12, rate stays 10.00%.
    await withOrg(orgId, () => editOrder(w.db, w.stripe, orgId, order2.id, {
      by: "admin", note: "Add taxable unit", ops: [{ op: "add", variantId: w.shop.A.id, quantity: 1 }],
    }, new Date()));
    rep = await report();
    assert.equal(rep.totals[0].taxableSalesMinor, 12000);
    assert.equal(rep.totals[0].netTaxLiabilityMinor, 1200);
    assert.equal(rep.totals[0].effectiveRateBps, 1000);

    // Edit adding 1 x $20 exempt (+$0 tax) -> taxableSales stays $120, netTax stays $12, rate stays 10.00%.
    await withOrg(orgId, () => editOrder(w.db, w.stripe, orgId, order2.id, {
      by: "admin", note: "Add exempt unit", ops: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }],
    }, new Date()));
    rep = await report();
    assert.equal(rep.totals[0].taxableSalesMinor, 12000);
    assert.equal(rep.totals[0].netTaxLiabilityMinor, 1200);
    assert.equal(rep.totals[0].effectiveRateBps, 1000);

    // Edit removing 1 x $40 taxable (-$4 tax) -> taxableSales drops to $80, netTax drops to $8, rate stays 10.00%.
    const order2Lines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order2.id), eq(orderLines.variantId, w.shop.A.id)));
    await withOrg(orgId, () => editOrder(w.db, w.stripe, orgId, order2.id, {
      by: "admin", note: "Remove taxable unit", ops: [{ op: "remove", lineId: order2Lines[0].id }],
    }, new Date()));
    rep = await report();
    assert.equal(rep.totals[0].taxableSalesMinor, 8000);
    assert.equal(rep.totals[0].netTaxLiabilityMinor, 800);
    assert.equal(rep.totals[0].effectiveRateBps, 1000);

    // CSV export includes gross_sales, taxable_sales, net_tax_liability, and effective_rate_bps.
    const csvRes = await w.app.request(`/admin/v1/orgs/${orgId}/reports/tax-liability.csv`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(csvRes.status, 200);
    const { records } = parseCsvRecords(await csvRes.text());
    assert.equal(records.length, 1);
    assert.equal(records[0].taxable_sales, "80.00");
    assert.equal(records[0].net_tax_liability, "8.00");
    assert.equal(records[0].effective_rate_bps, "1000");
  });

  test("taxed shipping is included in taxable sales while untaxed shipping and all-exempt orders are excluded", async () => {
    const w2 = await orderWorld("taxliabship", { stockA: 50 });
    try {
      const { orgId } = w2.shop;
      await w2.db.update(shops).set({ taxMode: "stripe_tax", ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      w2.stripe.taxRateBps = 1000;
      await w2.db.update(variants).set({ priceMinor: 8000n, taxable: true }).where(and(eq(variants.orgId, orgId), eq(variants.id, w2.shop.A.id)));
      await w2.db.update(variants).set({ priceMinor: 2000n, taxable: false }).where(and(eq(variants.orgId, orgId), eq(variants.id, w2.shop.B.id)));

      // Order 1: $80 taxable ($8 tax) + $5 taxed shipping ($0.50 shipping tax) -> taxableSales = $85, tax = $8.50, rate = 10.00%.
      const taxedShipOrder = await w2.place([{ variant: w2.shop.A, quantity: 1 }], { tax: 850, shippingTax: 50 });
      assert.equal(taxedShipOrder.shippingMinor, 500n);
      assert.equal(taxedShipOrder.shippingTaxMinor, 50n);

      // Order 2: $80 taxable ($8 tax) + $5 UNTAXED shipping ($0 shipping tax) -> taxableSales = $80, tax = $8.00, rate = 10.00%.
      await w2.place([{ variant: w2.shop.A, quantity: 1 }], { tax: 800, shippingTax: 0 });

      // Order 3: $20 exempt ($0 tax) + $5 untaxed shipping ($0 tax) -> taxableSales = $0, grossSales = $25.
      await w2.place([{ variant: w2.shop.B, quantity: 1 }], { tax: 0, shippingTax: 0 });

      const rep = await withOrg(orgId, () => taxLiability(w2.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(rep.totals.length, 1);
      // Gross sales = 8500 + 8500 + 2500 = 19500. Taxable sales = 8500 + 8000 + 0 = 16500. Net tax = 850 + 800 = 1650.
      assert.equal(rep.totals[0].grossSalesMinor, 19500);
      assert.equal(rep.totals[0].taxableSalesMinor, 16500);
      assert.equal(rep.totals[0].shippingTaxMinor, 50);
      assert.equal(rep.totals[0].netTaxLiabilityMinor, 1650);
      assert.equal(rep.totals[0].effectiveRateBps, 1000);

      // Refund the $5 taxed shipping ($0.50 shipping tax) on Order 1 -> taxableSales drops by $5 to $160, tax drops to $16, rate stays 10.00%.
      await w2.ok("POST", `/orders/${taxedShipOrder.id}/refunds`, { shipping: { fullRefund: true }, reason: "Refund shipping" }, 201);
      const afterShipRefund = await withOrg(orgId, () => taxLiability(w2.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(afterShipRefund.totals[0].taxableSalesMinor, 16000);
      assert.equal(afterShipRefund.totals[0].netTaxLiabilityMinor, 1600);
      assert.equal(afterShipRefund.totals[0].effectiveRateBps, 1000);
    } finally {
      await settleBackgroundEmails();
      await w2.done();
    }
  });

  test("tax-inclusive mixed order computes net taxable sales without double-counting included tax", async () => {
    const w3 = await orderWorld("taxliabinc", { stockA: 50 });
    try {
      const { orgId } = w3.shop;
      await w3.db.update(shops).set({ taxMode: "stripe_tax", pricesIncludeTax: true, ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      w3.stripe.taxRateBps = 1000;
      // A = $88 inclusive ($80 net + $8 tax), B = $20 exempt ($20 net + $0 tax), no shipping.
      await w3.db.update(variants).set({ priceMinor: 8800n, taxable: true, requiresShipping: false })
        .where(and(eq(variants.orgId, orgId), eq(variants.id, w3.shop.A.id)));
      await w3.db.update(variants).set({ priceMinor: 2000n, taxable: false, requiresShipping: false })
        .where(and(eq(variants.orgId, orgId), eq(variants.id, w3.shop.B.id)));

      await withTx(w3.db, (tx) => issueGiftCard(tx, orgId, {
        initialMinor: 1000, currency: "CAD", codeSha256: codeHash("TAXLIABINC000001"), lastCharacters: "0001", expiresAt: null, note: null,
      }, "test", randomUUIDv7()));

      const made = await writeCart(w3.shop.ctx, {
        kind: "create",
        input: {
          lines: [
            { merchandiseId: w3.shop.A.gid, quantity: 1 },
            { merchandiseId: w3.shop.B.gid, quantity: 1 },
          ],
          giftCardCodes: ["TAXL-IABI-NC00-0001"],
          buyerIdentity: { email: "inc@example.com", deliveryAddressPreferences: [{ deliveryAddress: ADDRESS }] },
        },
      });
      assert.deepEqual(made.userErrors, []);
      const started = await withOrg(orgId, () => startCheckout(w3.db, { ...fakeDeps(w3.stripe), stripe: w3.stripe }, made.cart!.credentials.token, made.cart!.credentials.key));
      assert.equal(started.kind, "page");
      const [ck] = await w3.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started.checkout.checkoutId)));
      const snap = ck.lines as SnapshotLine[];
      assert.equal(snap.find((l) => l.variantId === w3.shop.A.id)!.taxMinor, "800");
      assert.equal(snap.find((l) => l.variantId === w3.shop.B.id)!.taxMinor, "0");

      const completed = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: ck.id, orgId, sessionId: ck.stripeSessionId!,
        amountTotal: Number(ck.totalMinor! - ck.giftCardMinor), paymentIntent: "pi_taxliab_inc_1", email: "inc@example.com",
      }));
      assert.equal((await deliver(w3.app, orgId, completed)).status, 200);

      const rep = await withOrg(orgId, () => taxLiability(w3.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(rep.rows.length, 1);
      assert.equal(rep.rows[0].taxesIncluded, true);
      assert.equal(rep.rows[0].grossSalesMinor, 10000);
      assert.equal(rep.rows[0].taxableSalesMinor, 8000);
      assert.equal(rep.rows[0].grossTaxMinor, 800);
      assert.equal(rep.rows[0].netTaxLiabilityMinor, 800);
      assert.equal(rep.rows[0].effectiveRateBps, 1000);
    } finally {
      await settleBackgroundEmails();
      await w3.done();
    }
  });
});
