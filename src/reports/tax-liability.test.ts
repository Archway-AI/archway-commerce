import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { startCheckout, type SnapshotLine } from "../checkout/start.ts";
import { deliver, fakeDeps, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, orderLines, orders, refunds, shops, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { parseCsvRecords } from "../importer/csv.ts";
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
    } finally {
      await settleBackgroundEmails();
      await w3.done();
    }
  });
});
