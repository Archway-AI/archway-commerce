import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { startCheckout, type SnapshotLine } from "../checkout/start.ts";
import { deliver, fakeDeps, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, orderEdits, orderLines, orders, refunds, shops, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { parseCsvRecords } from "../importer/csv.ts";
import { mailingAddress } from "../orders/address.ts";
import { editOrder } from "../orders/edit.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { taxLiability, parseRange } from "./reports.ts";

const ADDRESS = { address1: "1 King St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6" };

describe("tax liability report: accurate taxable sales basis", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("taxliab", { stockA: 100 });
    const { orgId } = w.shop;
    await w.db.update(shops).set({ taxMode: "stripe_tax", ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
    w.stripe.taxRateBps = 1000;
    await w.db.update(variants).set({ priceMinor: 4000n, taxable: true, requiresShipping: false })
      .where(and(eq(variants.orgId, orgId), eq(variants.id, w.shop.A.id)));
    await w.db.update(variants).set({ priceMinor: 2000n, taxable: false, requiresShipping: false })
      .where(and(eq(variants.orgId, orgId), eq(variants.id, w.shop.B.id)));
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const report = () => withOrg(w.shop.orgId, () => taxLiability(w.db, w.shop.orgId, parseRange(() => undefined, "UTC")));

  test("mixed taxable/exempt order -> exempt refund -> partial taxable refund -> taxable edit -> exempt edit", async () => {
    const { orgId } = w.shop;
    await withTx(w.db, (tx) => issueGiftCard(tx, orgId, {
      initialMinor: 1000, currency: "CAD", codeSha256: codeHash("TAXLIAB000000001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));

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

    let rep = await report();
    assert.equal(rep.rows.length, 1);
    assert.equal(rep.rows[0].grossSalesMinor, 10000);
    assert.equal(rep.rows[0].taxableSalesMinor, 8000);
    assert.equal(rep.rows[0].grossTaxMinor, 800);
    assert.equal(rep.rows[0].refundedTaxMinor, 0);
    assert.equal(rep.rows[0].netTaxLiabilityMinor, 800);
    assert.equal(rep.rows[0].effectiveRateBps, 1000);

    await w.ok("POST", `/orders/${order.id}/refunds`, {
      refundLineItems: [{ lineItemId: lineB.id, quantity: 1 }],
      reason: "Refund exempt line",
    }, 201);
    rep = await report();
    assert.equal(rep.rows[0].taxableSalesMinor, 8000);
    assert.equal(rep.rows[0].refundedTaxMinor, 0);
    assert.equal(rep.rows[0].netTaxLiabilityMinor, 800);
    assert.equal(rep.rows[0].effectiveRateBps, 1000);

    await w.ok("POST", `/orders/${order.id}/refunds`, {
      refundLineItems: [{ lineItemId: lineA.id, quantity: 1 }],
      reason: "Partial refund taxable line",
    }, 201);
    rep = await report();
    assert.equal(rep.rows[0].taxableSalesMinor, 4000);
    assert.equal(rep.rows[0].refundedTaxMinor, 400);
    assert.equal(rep.rows[0].netTaxLiabilityMinor, 400);
    assert.equal(rep.rows[0].effectiveRateBps, 1000);

    const order2 = await w.place([{ variant: w.shop.A, quantity: 1 }], { tax: 400, shippingTax: 0 });
    await w.db.update(orderLines).set({ taxMinor: 400n, taxRecoveryState: "known" })
      .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order2.id)));
    rep = await report();
    assert.equal(rep.totals[0].taxableSalesMinor, 8000);
    assert.equal(rep.totals[0].netTaxLiabilityMinor, 800);
    assert.equal(rep.totals[0].effectiveRateBps, 1000);

    await withOrg(orgId, () => editOrder(w.db, w.stripe, orgId, order2.id, {
      by: "admin", note: "Add taxable unit", ops: [{ op: "add", variantId: w.shop.A.id, quantity: 1 }],
    }, new Date()));
    rep = await report();
    assert.equal(rep.totals[0].taxableSalesMinor, 12000);
    assert.equal(rep.totals[0].netTaxLiabilityMinor, 1200);
    assert.equal(rep.totals[0].effectiveRateBps, 1000);

    await withOrg(orgId, () => editOrder(w.db, w.stripe, orgId, order2.id, {
      by: "admin", note: "Add exempt unit", ops: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }],
    }, new Date()));
    rep = await report();
    assert.equal(rep.totals[0].taxableSalesMinor, 12000);
    assert.equal(rep.totals[0].netTaxLiabilityMinor, 1200);
    assert.equal(rep.totals[0].effectiveRateBps, 1000);

    const order2Lines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order2.id), eq(orderLines.variantId, w.shop.A.id)));
    await withOrg(orgId, () => editOrder(w.db, w.stripe, orgId, order2.id, {
      by: "admin", note: "Remove taxable unit", ops: [{ op: "remove", lineId: order2Lines[0].id }],
    }, new Date()));
    rep = await report();
    assert.equal(rep.totals[0].taxableSalesMinor, 8000);
    assert.equal(rep.totals[0].netTaxLiabilityMinor, 800);
    assert.equal(rep.totals[0].effectiveRateBps, 1000);

    const csvRes = await w.app.request(`/admin/v1/orgs/${orgId}/reports/tax-liability.csv`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(csvRes.status, 200);
    const { records } = parseCsvRecords(await csvRes.text());
    assert.equal(records.length, 1);
    assert.equal(records[0].taxable_sales, "80.00");
    assert.equal(records[0].unclassified_sales, "0.00");
    assert.equal(records[0].basis_source, "recorded");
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

      const taxedShipOrder = await w2.place([{ variant: w2.shop.A, quantity: 1 }], { tax: 850, shippingTax: 50 });
      assert.equal(taxedShipOrder.shippingMinor, 500n);
      assert.equal(taxedShipOrder.shippingTaxMinor, 50n);

      await w2.place([{ variant: w2.shop.A, quantity: 1 }], { tax: 800, shippingTax: 0 });
      await w2.place([{ variant: w2.shop.B, quantity: 1 }], { tax: 0, shippingTax: 0 });

      const rep = await withOrg(orgId, () => taxLiability(w2.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(rep.totals.length, 1);
      assert.equal(rep.totals[0].grossSalesMinor, 19500);
      assert.equal(rep.totals[0].taxableSalesMinor, 16500);
      assert.equal(rep.totals[0].shippingTaxMinor, 50);
      assert.equal(rep.totals[0].netTaxLiabilityMinor, 1650);
      assert.equal(rep.totals[0].effectiveRateBps, 1000);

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

  test("split-tender refund across gift card and Stripe deducts taxable lines and taxed shipping exactly once", async () => {
    const ws = await orderWorld("taxliabsplit", { stockA: 50 });
    try {
      const { orgId } = ws.shop;
      await ws.db.update(shops).set({ taxMode: "stripe_tax", ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      ws.stripe.taxRateBps = 1000;
      await ws.db.update(variants).set({ priceMinor: 4000n, taxable: true, requiresShipping: true })
        .where(and(eq(variants.orgId, orgId), eq(variants.id, ws.shop.A.id)));
      await ws.db.update(variants).set({ priceMinor: 2000n, taxable: false, requiresShipping: true })
        .where(and(eq(variants.orgId, orgId), eq(variants.id, ws.shop.B.id)));

      await withTx(ws.db, (tx) => issueGiftCard(tx, orgId, {
        initialMinor: 3000, currency: "CAD", codeSha256: codeHash("TAXLIABSPLIT0001"), lastCharacters: "0001", expiresAt: null, note: null,
      }, "test", randomUUIDv7()));

      const made = await writeCart(ws.shop.ctx, {
        kind: "create",
        input: {
          lines: [
            { merchandiseId: ws.shop.A.gid, quantity: 2 },
            { merchandiseId: ws.shop.B.gid, quantity: 1 },
          ],
          giftCardCodes: ["TAXL-IABS-PLIT-0001"],
          buyerIdentity: { email: "split@example.com", deliveryAddressPreferences: [{ deliveryAddress: ADDRESS }] },
        },
      });
      assert.deepEqual(made.userErrors, []);
      const started = await withOrg(orgId, () => startCheckout(ws.db, { ...fakeDeps(ws.stripe), stripe: ws.stripe }, made.cart!.credentials.token, made.cart!.credentials.key));
      assert.equal(started.kind, "page");
      const [ck] = await ws.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started.checkout.checkoutId)));
      assert.equal(ck.giftCardMinor, 3000n);
      const completed = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: ck.id, orgId, sessionId: ck.stripeSessionId!,
        amountTotal: Number(ck.totalMinor! - ck.giftCardMinor), paymentIntent: "pi_taxliab_split_1", email: "split@example.com",
      }));
      assert.equal((await deliver(ws.app, orgId, completed)).status, 200);

      const [order] = await ws.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, ck.id)));
      const lines = await ws.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
      const lineA = lines.find((l) => l.variantId === ws.shop.A.id)!;
      const lineB = lines.find((l) => l.variantId === ws.shop.B.id)!;
      assert.equal(lineA.taxMinor, 800n);
      assert.equal(lineB.taxMinor, 0n);
      assert.equal(order.shippingMinor, 500n);
      assert.equal(order.shippingTaxMinor, 50n);

      const beforeRefund = await withOrg(orgId, () => taxLiability(ws.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(beforeRefund.rows[0].grossSalesMinor, 10500);
      assert.equal(beforeRefund.rows[0].taxableSalesMinor, 8500);
      assert.equal(beforeRefund.rows[0].grossTaxMinor, 850);

      await ws.ok("POST", `/orders/${order.id}/refunds`, {
        refundLineItems: [
          { lineItemId: lineA.id, quantity: 1 },
          { lineItemId: lineB.id, quantity: 1 },
        ],
        shipping: { fullRefund: true },
        reason: "Split-tender mixed refund with taxed shipping",
      }, 201);

      const splitRows = await ws.db.select().from(refunds)
        .where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id)));
      assert.equal(splitRows.length, 2);
      assert.ok(splitRows.every((r) => r.status === "succeeded"));
      assert.equal(splitRows.reduce((s, r) => s + r.taxMinor, 0n), 450n);

      const afterRefund = await withOrg(orgId, () => taxLiability(ws.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(afterRefund.rows[0].taxableSalesMinor, 4000);
      assert.equal(afterRefund.rows[0].refundedTaxMinor, 450);
      assert.equal(afterRefund.rows[0].netTaxLiabilityMinor, 400);
      assert.equal(afterRefund.rows[0].effectiveRateBps, 1000);

      await withTx(ws.db, (tx) => issueGiftCard(tx, orgId, {
        initialMinor: 700, currency: "CAD", codeSha256: codeHash("TAXLIABSPLIT0002"), lastCharacters: "0002", expiresAt: null, note: null,
      }, "test", randomUUIDv7()));
      const made2 = await writeCart(ws.shop.ctx, {
        kind: "create",
        input: {
          lines: [
            { merchandiseId: ws.shop.A.gid, quantity: 1 },
            { merchandiseId: ws.shop.B.gid, quantity: 1 },
          ],
          giftCardCodes: ["TAXL-IABS-PLIT-0002"],
          buyerIdentity: { email: "split2@example.com", deliveryAddressPreferences: [{ deliveryAddress: ADDRESS }] },
        },
      });
      assert.deepEqual(made2.userErrors, []);
      const started2 = await withOrg(orgId, () => startCheckout(ws.db, { ...fakeDeps(ws.stripe), stripe: ws.stripe }, made2.cart!.credentials.token, made2.cart!.credentials.key));
      assert.equal(started2.kind, "page");
      const [ck2] = await ws.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started2.checkout.checkoutId)));
      assert.equal(ck2.giftCardMinor, 700n);
      const completed2 = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: ck2.id, orgId, sessionId: ck2.stripeSessionId!,
        amountTotal: Number(ck2.totalMinor! - ck2.giftCardMinor), paymentIntent: "pi_taxliab_split_2", email: "split2@example.com",
      }));
      assert.equal((await deliver(ws.app, orgId, completed2)).status, 200);
      const [order2] = await ws.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, ck2.id)));
      const lines2 = await ws.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order2.id)));
      const line2A = lines2.find((l) => l.variantId === ws.shop.A.id)!;
      const line2B = lines2.find((l) => l.variantId === ws.shop.B.id)!;

      await ws.ok("POST", `/orders/${order2.id}/refunds`, {
        refundLineItems: [
          { lineItemId: line2A.id, quantity: 1 },
          { lineItemId: line2B.id, quantity: 1 },
        ],
        shipping: { fullRefund: true },
        reason: "Split-tender where both legs carry tax",
      }, 201);
      const splitRows2 = await ws.db.select().from(refunds)
        .where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order2.id)));
      assert.equal(splitRows2.length, 2);
      assert.ok(splitRows2.every((r) => r.status === "succeeded" && r.taxMinor > 0n));

      const afterRefund2 = await withOrg(orgId, () => taxLiability(ws.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(afterRefund2.rows[0].taxableSalesMinor, 4000);
      assert.equal(afterRefund2.rows[0].refundedTaxMinor, 900);
      assert.equal(afterRefund2.rows[0].netTaxLiabilityMinor, 400);
      assert.equal(afterRefund2.rows[0].effectiveRateBps, 1000);
    } finally {
      await settleBackgroundEmails();
      await ws.done();
    }
  });

  test("legacy order with null shipping_tax_minor deducts refunded taxed shipping from taxable sales", async () => {
    const wl = await orderWorld("taxliablegacy", { stockA: 50 });
    try {
      const { orgId } = wl.shop;
      await wl.db.update(shops).set({ taxMode: "stripe_tax", ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      wl.stripe.taxRateBps = 1000;
      await wl.db.update(variants).set({ priceMinor: 8000n, taxable: true }).where(and(eq(variants.orgId, orgId), eq(variants.id, wl.shop.A.id)));

      const order = await wl.place([{ variant: wl.shop.A, quantity: 1 }], { tax: 850, shippingTax: 50 });
      await wl.db.update(orderLines).set({ taxMinor: 800n, taxRecoveryState: "known" })
        .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
      await wl.db.update(orders).set({ shippingTaxMinor: null })
        .where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));

      const beforeRefund = await withOrg(orgId, () => taxLiability(wl.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(beforeRefund.totals[0].taxableSalesMinor, 8500);
      assert.equal(beforeRefund.totals[0].netTaxLiabilityMinor, 850);
      assert.equal(beforeRefund.totals[0].effectiveRateBps, 1000);

      await wl.db.insert(refunds).values({
        orgId,
        id: randomUUIDv7(),
        orderId: order.id,
        amountMinor: 550n,
        shippingMinor: 500n,
        taxMinor: 50n,
        status: "succeeded",
        reason: "Legacy shipping refund",
      });

      const afterRefund = await withOrg(orgId, () => taxLiability(wl.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(afterRefund.totals[0].taxableSalesMinor, 8000);
      assert.equal(afterRefund.totals[0].refundedTaxMinor, 50);
      assert.equal(afterRefund.totals[0].netTaxLiabilityMinor, 800);
      assert.equal(afterRefund.totals[0].effectiveRateBps, 1000);
    } finally {
      await settleBackgroundEmails();
      await wl.done();
    }
  });

  test("tax-inclusive mixed order computes net taxable sales without double-counting included tax", async () => {
    const w3 = await orderWorld("taxliabinc", { stockA: 50 });
    try {
      const { orgId } = w3.shop;
      await w3.db.update(shops).set({ taxMode: "stripe_tax", pricesIncludeTax: true, ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      w3.stripe.taxRateBps = 1000;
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
      assert.equal(rep.rows[0].unclassifiedSalesMinor, "0");
      assert.equal(rep.rows[0].basisSource, "recorded");
      assert.equal(rep.basisSource, "recorded");
      assert.equal(rep.unclassifiedSalesMinor, "0");
    } finally {
      await settleBackgroundEmails();
      await w3.done();
    }
  });

  test("toggling variant.taxable after a historical order does not alter historical taxableSalesMinor; unrecorded lines stay explicitly unclassified", async () => {
    const wh = await orderWorld("taxliabhist", { stockA: 50 });
    try {
      const { orgId } = wh.shop;
      await wh.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n, ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      wh.stripe.taxRateBps = 1000;
      await wh.db.update(variants).set({ priceMinor: 8000n, taxable: true, requiresShipping: false })
        .where(and(eq(variants.orgId, orgId), eq(variants.id, wh.shop.A.id)));
      await wh.db.update(variants).set({ priceMinor: 2000n, taxable: false, requiresShipping: false })
        .where(and(eq(variants.orgId, orgId), eq(variants.id, wh.shop.B.id)));

      const recordedOrderId = randomUUIDv7();
      const addr = mailingAddress({ countryCode: "CA", provinceCode: "ON" });
      await wh.db.insert(orders).values({
        orgId,
        id: recordedOrderId,
        legacyId: 8001n,
        number: 8001,
        email: "recorded@example.com",
        currency: "CAD",
        financialStatus: "paid",
        subtotalMinor: 10000n,
        discountMinor: 0n,
        shippingMinor: 0n,
        shippingTaxMinor: 0n,
        taxMinor: 800n,
        totalMinor: 10800n,
        stripeAmountTotalMinor: 10800n,
        capturedMinor: 10800n,
        taxProvider: "stripe_tax",
        shippingAddress: addr,
        stripeCheckoutSessionId: `cs_rec_${recordedOrderId}`,
        placedAt: new Date(),
      });
      await wh.db.insert(orderLines).values([
        {
          orgId, id: randomUUIDv7(), orderId: recordedOrderId, variantId: wh.shop.A.id,
          productTitle: "Tee", variantTitle: "A", quantity: 1, unitPriceMinor: 8000n,
          discountMinor: 0n, taxMinor: 800n, taxRecoveryState: "known", requiresShipping: false,
        },
        {
          orgId, id: randomUUIDv7(), orderId: recordedOrderId, variantId: wh.shop.B.id,
          productTitle: "Tee", variantTitle: "B", quantity: 1, unitPriceMinor: 2000n,
          discountMinor: 0n, taxMinor: 0n, taxRecoveryState: "known", requiresShipping: false,
        },
      ]);

      const recordedOnly = await withOrg(orgId, () => taxLiability(wh.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(recordedOnly.basisSource, "recorded");
      assert.equal(recordedOnly.unclassifiedSalesMinor, "0");
      assert.equal(recordedOnly.rows[0].taxableSalesMinor, 8000);
      assert.equal(recordedOnly.rows[0].unclassifiedSalesMinor, "0");
      assert.equal(recordedOnly.rows[0].basisSource, "recorded");

      const historicalOrderId = randomUUIDv7();
      await wh.db.insert(orders).values({
        orgId,
        id: historicalOrderId,
        legacyId: 8002n,
        number: 8002,
        email: "legacy@example.com",
        currency: "CAD",
        financialStatus: "paid",
        subtotalMinor: 10000n,
        discountMinor: 0n,
        shippingMinor: 0n,
        shippingTaxMinor: 0n,
        taxMinor: 800n,
        totalMinor: 10800n,
        stripeAmountTotalMinor: 10800n,
        capturedMinor: 10800n,
        taxProvider: "stripe_tax",
        shippingAddress: addr,
        stripeCheckoutSessionId: `cs_hist_${historicalOrderId}`,
        placedAt: new Date(),
      });
      await wh.db.insert(orderLines).values([
        {
          orgId, id: randomUUIDv7(), orderId: historicalOrderId, variantId: wh.shop.A.id,
          productTitle: "Tee", variantTitle: "A", quantity: 1, unitPriceMinor: 8000n,
          discountMinor: 0n, taxMinor: 0n, taxRecoveryState: "pending", requiresShipping: false,
        },
        {
          orgId, id: randomUUIDv7(), orderId: historicalOrderId, variantId: wh.shop.B.id,
          productTitle: "Tee", variantTitle: "B", quantity: 1, unitPriceMinor: 2000n,
          discountMinor: 0n, taxMinor: 0n, taxRecoveryState: null, requiresShipping: false,
        },
      ]);

      const beforeToggle = await withOrg(orgId, () => taxLiability(wh.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(beforeToggle.basisSource, "mixed_historical");
      assert.equal(beforeToggle.unclassifiedSalesMinor, "10000");
      assert.equal(beforeToggle.rows[0].grossSalesMinor, 20000);
      assert.equal(beforeToggle.rows[0].taxableSalesMinor, 8000);
      assert.equal(beforeToggle.rows[0].unclassifiedSalesMinor, "10000");
      assert.equal(beforeToggle.rows[0].basisSource, "mixed_historical");
      assert.equal(beforeToggle.totals[0].taxableSalesMinor, 8000);
      assert.equal(beforeToggle.totals[0].unclassifiedSalesMinor, "10000");
      assert.equal(beforeToggle.totals[0].basisSource, "mixed_historical");

      await wh.db.update(variants).set({ taxable: false }).where(and(eq(variants.orgId, orgId), eq(variants.id, wh.shop.A.id)));
      await wh.db.update(variants).set({ taxable: true }).where(and(eq(variants.orgId, orgId), eq(variants.id, wh.shop.B.id)));

      const afterToggle = await withOrg(orgId, () => taxLiability(wh.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(afterToggle.basisSource, "mixed_historical");
      assert.equal(afterToggle.unclassifiedSalesMinor, "10000");
      assert.equal(afterToggle.rows[0].taxableSalesMinor, 8000);
      assert.equal(afterToggle.rows[0].unclassifiedSalesMinor, "10000");
      assert.equal(afterToggle.rows[0].basisSource, "mixed_historical");
      assert.equal(afterToggle.rows[0].netTaxLiabilityMinor, 1600);
      assert.equal(afterToggle.totals[0].taxableSalesMinor, 8000);
      assert.equal(afterToggle.totals[0].unclassifiedSalesMinor, "10000");
      assert.equal(afterToggle.totals[0].basisSource, "mixed_historical");

      const csvRes = await wh.app.request(`/admin/v1/orgs/${orgId}/reports/tax-liability.csv`, {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(csvRes.status, 200);
      const { records: histRecords } = parseCsvRecords(await csvRes.text());
      assert.equal(histRecords.length, 1);
      assert.equal(histRecords[0].taxable_sales, "80.00");
      assert.equal(histRecords[0].unclassified_sales, "100.00");
      assert.equal(histRecords[0].basis_source, "mixed_historical");
    } finally {
      await settleBackgroundEmails();
      await wh.done();
    }
  });

  test("multi-currency tax liability sets top-level unclassifiedSalesMinor to null while keeping per-currency totals and CSV rows authoritative", async () => {
    const wm = await orderWorld("taxliabmulti", { stockA: 50 });
    try {
      const { orgId } = wm.shop;
      await wm.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n, ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      const caAddr = mailingAddress({ countryCode: "CA", provinceCode: "ON" });
      const usAddr = mailingAddress({ countryCode: "US", provinceCode: "NY" });

      const cadOrderId = randomUUIDv7();
      const usdOrderId = randomUUIDv7();
      await wm.db.insert(orders).values([
        {
          orgId, id: cadOrderId, legacyId: 9001n, number: 9001, email: "cad@example.com", currency: "CAD",
          financialStatus: "paid", subtotalMinor: 5000n, discountMinor: 0n, shippingMinor: 0n, shippingTaxMinor: 0n,
          taxMinor: 500n, totalMinor: 5500n, stripeAmountTotalMinor: 5500n, capturedMinor: 5500n,
          taxProvider: "stripe_tax", shippingAddress: caAddr, stripeCheckoutSessionId: `cs_cad_${cadOrderId}`, placedAt: new Date(),
        },
        {
          orgId, id: usdOrderId, legacyId: 9002n, number: 9002, email: "usd@example.com", currency: "USD",
          financialStatus: "paid", subtotalMinor: 3000n, discountMinor: 0n, shippingMinor: 0n, shippingTaxMinor: 0n,
          taxMinor: 240n, totalMinor: 3240n, stripeAmountTotalMinor: 3240n, capturedMinor: 3240n,
          taxProvider: "stripe_tax", shippingAddress: usAddr, stripeCheckoutSessionId: `cs_usd_${usdOrderId}`, placedAt: new Date(),
        },
      ]);
      await wm.db.insert(orderLines).values([
        {
          orgId, id: randomUUIDv7(), orderId: cadOrderId, variantId: wm.shop.A.id,
          productTitle: "Tee", variantTitle: "A", quantity: 1, unitPriceMinor: 5000n,
          discountMinor: 0n, taxMinor: 0n, taxRecoveryState: null, requiresShipping: false,
        },
        {
          orgId, id: randomUUIDv7(), orderId: usdOrderId, variantId: wm.shop.A.id,
          productTitle: "Tee", variantTitle: "A", quantity: 1, unitPriceMinor: 3000n,
          discountMinor: 0n, taxMinor: 0n, taxRecoveryState: "pending", requiresShipping: false,
        },
      ]);

      const rep = await withOrg(orgId, () => taxLiability(wm.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(rep.basisSource, "mixed_historical");
      assert.equal(rep.unclassifiedSalesMinor, null, "multi-currency report must not sum different currencies into one scalar");
      assert.equal(rep.totals.length, 2);
      const cadTotal = rep.totals.find((t) => t.currency === "CAD")!;
      const usdTotal = rep.totals.find((t) => t.currency === "USD")!;
      assert.equal(cadTotal.unclassifiedSalesMinor, "5000");
      assert.equal(cadTotal.basisSource, "mixed_historical");
      assert.equal(usdTotal.unclassifiedSalesMinor, "3000");
      assert.equal(usdTotal.basisSource, "mixed_historical");

      const csvRes = await wm.app.request(`/admin/v1/orgs/${orgId}/reports/tax-liability.csv`, {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(csvRes.status, 200);
      const { records } = parseCsvRecords(await csvRes.text());
      assert.equal(records.length, 2);
      const cadRow = records.find((r) => r.currency === "CAD")!;
      const usdRow = records.find((r) => r.currency === "USD")!;
      assert.equal(cadRow.unclassified_sales, "50.00");
      assert.equal(cadRow.basis_source, "mixed_historical");
      assert.equal(usdRow.unclassified_sales, "30.00");
      assert.equal(usdRow.basis_source, "mixed_historical");
    } finally {
      await settleBackgroundEmails();
      await wm.done();
    }
  });

  test("partial refund of a low-priced taxable item whose rounded refund tax is 0 still reduces taxableSalesMinor", async () => {
    const wz = await orderWorld("taxliabzero", { stockA: 100 });
    try {
      const { orgId } = wz.shop;
      await wz.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n, ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      wz.stripe.taxRateBps = 1000;
      await wz.db.update(variants).set({ priceMinor: 4n, taxable: true, requiresShipping: false })
        .where(and(eq(variants.orgId, orgId), eq(variants.id, wz.shop.A.id)));
      await wz.db.update(variants).set({ priceMinor: 2000n, taxable: false, requiresShipping: false })
        .where(and(eq(variants.orgId, orgId), eq(variants.id, wz.shop.B.id)));

      await withTx(wz.db, (tx) => issueGiftCard(tx, orgId, {
        initialMinor: 500, currency: "CAD", codeSha256: codeHash("TAXLIABZERO00001"), lastCharacters: "0001", expiresAt: null, note: null,
      }, "test", randomUUIDv7()));

      const made = await writeCart(wz.shop.ctx, {
        kind: "create",
        input: {
          lines: [
            { merchandiseId: wz.shop.A.gid, quantity: 10 },
            { merchandiseId: wz.shop.B.gid, quantity: 1 },
          ],
          giftCardCodes: ["TAXL-IABZ-ERO0-0001"],
          buyerIdentity: { email: "penny@example.com", deliveryAddressPreferences: [{ deliveryAddress: ADDRESS }] },
        },
      });
      assert.deepEqual(made.userErrors, []);
      const started = await withOrg(orgId, () => startCheckout(wz.db, { ...fakeDeps(wz.stripe), stripe: wz.stripe }, made.cart!.credentials.token, made.cart!.credentials.key));
      assert.equal(started.kind, "page");
      const [ck] = await wz.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started.checkout.checkoutId)));
      const completed = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: ck.id, orgId, sessionId: ck.stripeSessionId!,
        amountTotal: Number(ck.totalMinor! - ck.giftCardMinor), paymentIntent: "pi_taxliab_zero_1", email: "penny@example.com",
      }));
      assert.equal((await deliver(wz.app, orgId, completed)).status, 200);

      const [order] = await wz.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, ck.id)));
      const lines = await wz.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
      const lineA = lines.find((l) => l.variantId === wz.shop.A.id)!;
      const lineB = lines.find((l) => l.variantId === wz.shop.B.id)!;
      assert.equal(lineA.taxMinor, 4n);
      assert.equal(lineB.taxMinor, 0n);

      const before = await withOrg(orgId, () => taxLiability(wz.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(before.rows[0].taxableSalesMinor, 40);
      assert.equal(before.rows[0].grossTaxMinor, 4);
      assert.equal(before.rows[0].basisSource, "recorded");
      assert.equal(before.rows[0].unclassifiedSalesMinor, "0");

      const refA = await wz.ok("POST", `/orders/${order.id}/refunds`, {
        refundLineItems: [{ lineItemId: lineA.id, quantity: 1 }],
        reason: "Refund single low-priced taxable unit with zero rounded tax",
      }, 201);
      assert.equal(Number(refA.refund.amountMinor), 4);
      assert.equal(Number(refA.refund.taxMinor), 0);

      const afterTaxableZeroTaxRefund = await withOrg(orgId, () => taxLiability(wz.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(afterTaxableZeroTaxRefund.rows[0].taxableSalesMinor, 36);
      assert.equal(afterTaxableZeroTaxRefund.rows[0].refundedTaxMinor, 0);
      assert.equal(afterTaxableZeroTaxRefund.rows[0].netTaxLiabilityMinor, 4);

      await wz.ok("POST", `/orders/${order.id}/refunds`, {
        refundLineItems: [{ lineItemId: lineB.id, quantity: 1 }],
        reason: "Refund exempt line",
      }, 201);
      const afterExemptRefund = await withOrg(orgId, () => taxLiability(wz.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(afterExemptRefund.rows[0].taxableSalesMinor, 36);
      assert.equal(afterExemptRefund.rows[0].netTaxLiabilityMinor, 4);

      const untaxed = await wz.place([{ variant: wz.shop.B, quantity: 1 }], { tax: 0, shippingTax: 0 });
      await wz.ok("POST", `/orders/${untaxed.id}/refunds`, { amountMinor: 100, reason: "Goodwill on untaxed order" }, 201);
      const afterGoodwill = await withOrg(orgId, () => taxLiability(wz.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(afterGoodwill.totals[0].taxableSalesMinor, 36);
    } finally {
      await settleBackgroundEmails();
      await wz.done();
    }
  });

  test("historical orders with no cm__order_lines rows classify merchandise in unclassifiedSalesMinor rather than overstating taxableSalesMinor", async () => {
    const w0 = await orderWorld("taxliablineless", { stockA: 20 });
    try {
      const { orgId } = w0.shop;
      await w0.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n, ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      const addr = mailingAddress({ countryCode: "CA", provinceCode: "ON" });

      const orderNoLinesId = randomUUIDv7();
      await w0.db.insert(orders).values({
        orgId, id: orderNoLinesId, legacyId: 9101n, number: 9101, email: "lineless1@example.com", currency: "CAD",
        financialStatus: "paid", subtotalMinor: 10000n, discountMinor: 1000n, shippingMinor: 0n, shippingTaxMinor: 0n,
        taxMinor: 900n, totalMinor: 9900n, stripeAmountTotalMinor: 9900n, capturedMinor: 9900n,
        taxProvider: "stripe_tax", shippingAddress: addr, stripeCheckoutSessionId: `cs_ll1_${orderNoLinesId}`, placedAt: new Date(),
      });

      const rep1 = await withOrg(orgId, () => taxLiability(w0.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(rep1.basisSource, "mixed_historical");
      assert.equal(rep1.unclassifiedSalesMinor, "9000");
      assert.equal(rep1.rows[0].grossSalesMinor, 9000);
      assert.equal(rep1.rows[0].taxableSalesMinor, 0);
      assert.equal(rep1.rows[0].unclassifiedSalesMinor, "9000");
      assert.equal(rep1.rows[0].basisSource, "mixed_historical");
      assert.equal(rep1.rows[0].netTaxLiabilityMinor, 900);

      const orderKnownShipId = randomUUIDv7();
      await w0.db.insert(orders).values({
        orgId, id: orderKnownShipId, legacyId: 9102n, number: 9102, email: "lineless2@example.com", currency: "CAD",
        financialStatus: "paid", subtotalMinor: 10000n, discountMinor: 0n, shippingMinor: 500n, shippingTaxMinor: 50n,
        taxMinor: 850n, totalMinor: 11350n, stripeAmountTotalMinor: 11350n, capturedMinor: 11350n,
        taxProvider: "stripe_tax", shippingAddress: addr, stripeCheckoutSessionId: `cs_ll2_${orderKnownShipId}`, placedAt: new Date(),
      });

      const rep2 = await withOrg(orgId, () => taxLiability(w0.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(rep2.rows[0].taxableSalesMinor, 500);
      assert.equal(rep2.rows[0].unclassifiedSalesMinor, "19000");
      assert.equal(rep2.rows[0].basisSource, "mixed_historical");

      const orderNullShipId = randomUUIDv7();
      await w0.db.insert(orders).values({
        orgId, id: orderNullShipId, legacyId: 9103n, number: 9103, email: "lineless3@example.com", currency: "CAD",
        financialStatus: "paid", subtotalMinor: 4000n, discountMinor: 0n, shippingMinor: 500n, shippingTaxMinor: null,
        taxMinor: 450n, totalMinor: 4950n, stripeAmountTotalMinor: 4950n, capturedMinor: 4950n,
        taxProvider: "stripe_tax", shippingAddress: addr, stripeCheckoutSessionId: `cs_ll3_${orderNullShipId}`, placedAt: new Date(),
      });

      const rep3 = await withOrg(orgId, () => taxLiability(w0.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(rep3.rows[0].taxableSalesMinor, 500);
      assert.equal(rep3.rows[0].unclassifiedSalesMinor, "23500");

      await w0.db.insert(refunds).values({
        orgId, id: randomUUIDv7(), orderId: orderNoLinesId,
        amountMinor: 9900n, shippingMinor: 0n, taxMinor: 900n, status: "succeeded", reason: "Full historical refund",
      });
      const repAfterRefund = await withOrg(orgId, () => taxLiability(w0.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(repAfterRefund.rows[0].taxableSalesMinor, 500);
      assert.equal(repAfterRefund.rows[0].unclassifiedSalesMinor, "14500");
      assert.equal(repAfterRefund.rows[0].basisSource, "mixed_historical");

      const csvRes = await w0.app.request(`/admin/v1/orgs/${orgId}/reports/tax-liability.csv`, {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(csvRes.status, 200);
      const { records } = parseCsvRecords(await csvRes.text());
      assert.equal(records.length, 1);
      assert.equal(records[0].taxable_sales, "5.00");
      assert.equal(records[0].unclassified_sales, "145.00");
      assert.equal(records[0].basis_source, "mixed_historical");

      const orderUntaxedId = randomUUIDv7();
      await w0.db.insert(orders).values({
        orgId, id: orderUntaxedId, legacyId: 9104n, number: 9104, email: "lineless4@example.com", currency: "USD",
        financialStatus: "paid", subtotalMinor: 3000n, discountMinor: 0n, shippingMinor: 0n, shippingTaxMinor: 0n,
        taxMinor: 0n, totalMinor: 3000n, stripeAmountTotalMinor: 3000n, capturedMinor: 3000n,
        taxProvider: "stripe_tax", shippingAddress: mailingAddress({ countryCode: "US", provinceCode: "NY" }),
        stripeCheckoutSessionId: `cs_ll4_${orderUntaxedId}`, placedAt: new Date(),
      });
      const rep4 = await withOrg(orgId, () => taxLiability(w0.db, orgId, parseRange(() => undefined, "UTC")));
      const usdRow = rep4.rows.find((r) => r.currency === "USD")!;
      assert.equal(usdRow.taxableSalesMinor, 0);
      assert.equal(usdRow.unclassifiedSalesMinor, "0");
      assert.equal(usdRow.basisSource, "recorded");
    } finally {
      await settleBackgroundEmails();
      await w0.done();
    }
  });

  test("amount-only refunds on line-present unknown-tax orders and negative edits on line-less or unknown-tax historical orders adjust unclassifiedSalesMinor without driving taxableSalesMinor negative", async () => {
    const wu = await orderWorld("taxliabneg", { stockA: 20 });
    try {
      const { orgId } = wu.shop;
      await wu.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n, ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));
      const addr = mailingAddress({ countryCode: "CA", provinceCode: "ON" });

      // 1. Line-present unknown-tax historical order: 2 lines with taxMinor = 0 and unknown taxRecoveryState.
      const lineUnknownOrderId = randomUUIDv7();
      await wu.db.insert(orders).values({
        orgId, id: lineUnknownOrderId, legacyId: 9201n, number: 9201, email: "unknown-lines@example.com", currency: "CAD",
        financialStatus: "paid", subtotalMinor: 10000n, discountMinor: 0n, shippingMinor: 0n, shippingTaxMinor: 0n,
        taxMinor: 800n, totalMinor: 10800n, stripeAmountTotalMinor: 10800n, capturedMinor: 10800n,
        taxProvider: "stripe_tax", shippingAddress: addr, stripeCheckoutSessionId: `cs_unk_${lineUnknownOrderId}`, placedAt: new Date(),
      });
      await wu.db.insert(orderLines).values([
        {
          orgId, id: randomUUIDv7(), orderId: lineUnknownOrderId, variantId: wu.shop.A.id,
          productTitle: "Tee", variantTitle: "A", quantity: 1, unitPriceMinor: 8000n,
          discountMinor: 0n, taxMinor: 0n, taxRecoveryState: "pending", requiresShipping: false,
        },
        {
          orgId, id: randomUUIDv7(), orderId: lineUnknownOrderId, variantId: wu.shop.B.id,
          productTitle: "Tee", variantTitle: "B", quantity: 1, unitPriceMinor: 2000n,
          discountMinor: 0n, taxMinor: 0n, taxRecoveryState: null, requiresShipping: false,
        },
      ]);

      // Amount-only refund (no cm__refund_lines) on that line-present unknown-tax order.
      await wu.db.insert(refunds).values({
        orgId, id: randomUUIDv7(), orderId: lineUnknownOrderId,
        amountMinor: 5400n, shippingMinor: 0n, taxMinor: 400n, status: "succeeded", reason: "Amount-only historical refund",
      });

      const repAfterAmtRefund = await withOrg(orgId, () => taxLiability(wu.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(repAfterAmtRefund.rows[0].taxableSalesMinor, 0, "amount-only refund on unknown-tax line-present order must NOT drive taxableSalesMinor negative");
      assert.equal(repAfterAmtRefund.rows[0].unclassifiedSalesMinor, "5000");
      assert.equal(repAfterAmtRefund.rows[0].netTaxLiabilityMinor, 400);

      // Negative order edit (with recorded change entries) on that same line-present unknown-tax order.
      await wu.db.insert(orderEdits).values({
        orgId, id: randomUUIDv7(), orderId: lineUnknownOrderId, actor: "admin",
        priceDifferenceMinor: -2200n, shippingDifferenceMinor: 0n, taxDifferenceMinor: -200n,
        changes: [{ op: "remove", lineId: randomUUIDv7(), variantId: wu.shop.B.id, title: "Tee B", fromQuantity: 1, toQuantity: 0, unitPriceMinor: "2000", grossMinor: "-2200", taxChangeMinor: "-200" }],
        createdAt: new Date(),
      });

      const repAfterUnknownLineEdit = await withOrg(orgId, () => taxLiability(wu.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(repAfterUnknownLineEdit.rows[0].taxableSalesMinor, 0, "negative edit on unknown-tax line-present order must NOT drive taxableSalesMinor negative");
      assert.equal(repAfterUnknownLineEdit.rows[0].unclassifiedSalesMinor, "3000");
      assert.equal(repAfterUnknownLineEdit.rows[0].netTaxLiabilityMinor, 200);

      // 2. Line-less historical order + negative order edit (no changes breakdown).
      const linelessOrderId = randomUUIDv7();
      await wu.db.insert(orders).values({
        orgId, id: linelessOrderId, legacyId: 9202n, number: 9202, email: "lineless-edit@example.com", currency: "CAD",
        financialStatus: "paid", subtotalMinor: 10000n, discountMinor: 0n, shippingMinor: 0n, shippingTaxMinor: 0n,
        taxMinor: 1000n, totalMinor: 11000n, stripeAmountTotalMinor: 11000n, capturedMinor: 11000n,
        taxProvider: "stripe_tax", shippingAddress: addr, stripeCheckoutSessionId: `cs_lle_${linelessOrderId}`, placedAt: new Date(),
      });
      await wu.db.insert(orderEdits).values({
        orgId, id: randomUUIDv7(), orderId: linelessOrderId, actor: "admin",
        priceDifferenceMinor: -3300n, shippingDifferenceMinor: 0n, taxDifferenceMinor: -300n,
        changes: [],
        createdAt: new Date(),
      });

      const repAfterLinelessEdit = await withOrg(orgId, () => taxLiability(wu.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(repAfterLinelessEdit.rows[0].taxableSalesMinor, 0, "negative edit on line-less historical order must NOT drive taxableSalesMinor negative");
      assert.equal(repAfterLinelessEdit.rows[0].unclassifiedSalesMinor, "10000", "3000 remaining from order 1 + (10000 - 3000) from line-less order 2");
      assert.equal(repAfterLinelessEdit.rows[0].netTaxLiabilityMinor, 900);
    } finally {
      await settleBackgroundEmails();
      await wu.done();
    }
  });
});
