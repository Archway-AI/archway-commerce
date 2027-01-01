// P0-3: cm__variants.taxable flows end-to-end into Stripe Tax (Hosted, Elements, quoteTender,
// Agent Checkout, Draft Orders, Order Edits, partial refund tax reversals) and non-Stripe adapters.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { agentHarness, UCP_ADDRESS } from "../checkout/agent-harness.ts";
import { startCheckout, type SnapshotLine } from "../checkout/start.ts";
import { recordSaleTax } from "../checkout/tax-sale.ts";
import { beginCheckout, deliver, fakeDeps, sessionObject, stripeEvent, testApp } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { carts, checkouts, customerAccountClients, discountCodes, inventoryLevels, orderLines, orders, products, refunds, shops, variants } from "../db/schema.ts";
import { issueTokens } from "../customer/store.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { TAX_SPLIT_FLAG } from "../money/tax-split.ts";
import { editOrder } from "../orders/edit.ts";
import { assessOrderTaxSplit, reconcileTaxSplitFlag } from "../orders/tax-split-flag.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { parseRange, taxLiability } from "../reports/reports.ts";
import { anrokTaxProvider } from "./anrok-adapter.ts";
import { avalaraTaxProvider } from "./avalara-adapter.ts";
import { FakeAnrok } from "./fake-anrok.ts";
import { FakeAvalara } from "./fake-avalara.ts";
import { effectiveStripeTaxCode, NON_TAXABLE_STRIPE_TAX_CODE } from "./product-tax-code.ts";

const ADDRESS = { address1: "1 King St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6" };

describe("effectiveStripeTaxCode", () => {
  test("returns txcd_00000000 whenever taxable is false, overriding any product tax code or account default", () => {
    assert.equal(effectiveStripeTaxCode({ taxable: false, taxCode: "txcd_99999999" }), NON_TAXABLE_STRIPE_TAX_CODE);
    assert.equal(effectiveStripeTaxCode({ taxable: false, taxCode: null }), NON_TAXABLE_STRIPE_TAX_CODE);
    assert.equal(effectiveStripeTaxCode({ taxable: false }), NON_TAXABLE_STRIPE_TAX_CODE);
    assert.equal(effectiveStripeTaxCode({ taxable: true, taxCode: "txcd_99999999" }), "txcd_99999999");
    assert.equal(effectiveStripeTaxCode({ taxable: true, taxCode: null }), undefined);
    assert.equal(effectiveStripeTaxCode({ taxCode: "txcd_20030000" }), "txcd_20030000");
    assert.equal(effectiveStripeTaxCode({}), undefined);
  });
});

describe("variant taxable flag across Stripe Tax checkout, edits, drafts, and refund reversals", () => {
  let w: OrderWorld;
  let productId: string;
  let taxableVariant: { id: string; gid: string; title: string };
  let exemptVariant: { id: string; gid: string; title: string };

  before(async () => {
    w = await orderWorld("vartaxable", { stockA: 100 });
    const { orgId } = w.shop;
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, orgId));
    w.stripe.taxRateBps = 1000;
    [{ id: productId }] = await w.db.select({ id: products.id }).from(products)
      .where(and(eq(products.orgId, orgId), eq(products.handle, "tee")));
    // Make A ($80, taxable) and B ($20, non-taxable) sibling variants of the same product.
    await w.db.update(variants).set({ priceMinor: 8000n, taxable: true }).where(and(eq(variants.orgId, orgId), eq(variants.id, w.shop.A.id)));
    await w.db.update(variants).set({ priceMinor: 2000n, taxable: false }).where(and(eq(variants.orgId, orgId), eq(variants.id, w.shop.B.id)));
    taxableVariant = w.shop.A;
    exemptVariant = w.shop.B;
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const setProductCode = (taxCode: string | null) =>
    w.db.update(products).set({ taxCode }).where(and(eq(products.orgId, w.shop.orgId), eq(products.id, productId)));

  for (const productTaxCode of ["txcd_99999999", null] as const) {
    const label = productTaxCode ?? "account default (null)";

    test(`Hosted and Embedded Elements Checkout send txcd_00000000 for non-taxable sibling variant (${label})`, async () => {
      await setProductCode(productTaxCode);
      for (const checkoutUi of ["hosted", "elements"] as const) {
        const app = testApp(w.db, fakeDeps(w.stripe, { checkoutUi }));
        const started = await beginCheckout(app, w.shop, w.stripe, [
          { variant: taxableVariant, quantity: 1 },
          { variant: exemptVariant, quantity: 1 },
        ]);
        const snap = started.checkout.lines as SnapshotLine[];
        const snapA = snap.find((l) => l.variantId === taxableVariant.id)!;
        const snapB = snap.find((l) => l.variantId === exemptVariant.id)!;
        assert.equal(snapA.taxable, true);
        assert.equal(snapB.taxable, false);
        assert.equal(snapB.taxCode, NON_TAXABLE_STRIPE_TAX_CODE);
        if (productTaxCode) assert.equal(snapA.taxCode, productTaxCode);
        else assert.equal("taxCode" in snapA, false);

        const params = started.session.params;
        assert.equal(checkoutUi === "elements" ? params.ui_mode : "hosted", checkoutUi);
        const itemA = params.line_items!.find((i) => i.metadata?.cart_line_id === snapA.lineId)!;
        const itemB = params.line_items!.find((i) => i.metadata?.cart_line_id === snapB.lineId)!;
        assert.equal(itemB.price_data!.product_data!.tax_code, NON_TAXABLE_STRIPE_TAX_CODE);
        if (productTaxCode) {
          assert.equal(itemA.price_data!.product_data!.tax_code, productTaxCode);
        } else {
          assert.equal("tax_code" in itemA.price_data!.product_data!, false);
        }
      }
    });
  }

  test("quoteTender with discount, shipping, and gift-card tender taxes only the taxable sibling and reverses $0 tax on exempt line refund", async () => {
    await setProductCode("txcd_99999999");
    const { orgId } = w.shop;
    const rawCode = "GIFT-TAX0-MIX1-0001";
    await withTx(w.db, (tx) => issueGiftCard(tx, orgId, {
      initialMinor: 1000, currency: "CAD", codeSha256: codeHash("GIFTTAX0MIX10001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));

    const made = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [
          { merchandiseId: taxableVariant.gid, quantity: 1 },
          { merchandiseId: exemptVariant.gid, quantity: 1 },
        ],
        discountCodes: ["SAVE10"],
        giftCardCodes: [rawCode],
        buyerIdentity: { email: "mixed-gift@example.com", deliveryAddressPreferences: [{ deliveryAddress: ADDRESS }] },
      },
    });
    assert.deepEqual(made.userErrors, []);
    const { token, key } = made.cart!.credentials;

    const beforeCalls = w.stripe.taxCalls.length;
    const started = await withOrg(orgId, () => startCheckout(w.db, { ...fakeDeps(w.stripe), stripe: w.stripe }, token, key));
    assert.equal(started.kind, "page");
    assert.equal(w.stripe.taxCalls.length, beforeCalls + 1);

    const calc = w.stripe.taxCalls.at(-1)!;
    const [ck] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started.checkout.checkoutId)));
    const snap = ck.lines as SnapshotLine[];
    const snapA = snap.find((l) => l.variantId === taxableVariant.id)!;
    const snapB = snap.find((l) => l.variantId === exemptVariant.id)!;

    const lineA = calc.line_items!.find((l) => l.reference === snapA.lineId)!;
    const lineB = calc.line_items!.find((l) => l.reference === snapB.lineId)!;
    // SAVE10 takes 10% off: A = 8000 - 800 = 7200 (taxable), B = 2000 - 200 = 1800 (non-taxable), shipping = 500 (taxable).
    assert.equal(lineA.amount, 7200);
    assert.equal(lineA.tax_code, "txcd_99999999");
    assert.equal(lineB.amount, 1800);
    assert.equal(lineB.tax_code, NON_TAXABLE_STRIPE_TAX_CODE);
    // 10% of (7200 + 500) = 770 tax (720 on A, 0 on B, 50 on shipping).
    assert.equal(ck.taxMinor, 770n);
    assert.equal(snapA.taxMinor, "720");
    assert.equal(snapB.taxMinor, "0");

    // Settle checkout via webhook so order + Stripe Tax sale transaction are recorded.
    const paidByCard = Number(ck.totalMinor! - ck.giftCardMinor);
    const pi = `pi_mixed_gift_${randomUUID().slice(0, 8)}`;
    const completed = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: ck.id, orgId, sessionId: ck.stripeSessionId!, amountTotal: paidByCard,
      paymentIntent: pi, email: "mixed-gift@example.com",
    }));
    assert.equal((await deliver(w.app, orgId, completed)).status, 200);

    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, ck.id)));
    const [recordedCk] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, ck.id)));
    assert.ok(recordedCk.taxTransactionId, "Stripe Tax sale transaction recorded");
    const dbLines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    const ordA = dbLines.find((l) => l.variantId === taxableVariant.id)!;
    const ordB = dbLines.find((l) => l.variantId === exemptVariant.id)!;
    assert.equal(ordA.taxMinor, 720n);
    assert.equal(ordB.taxMinor, 0n);

    // Partial refund 1: refund the non-taxable line B ($18 net, $0 tax), split across $10 gift card + $8 card.
    // Every tax reversal leg must target lineB with taxMinor: 0 (reversing $0 total tax, never flat-amount prorating).
    const reversalsBeforeB = w.stripe.taxReversals.length;
    const refB = await w.ok("POST", `/orders/${order.id}/refunds`, {
      refundLineItems: [{ lineItemId: ordB.id, quantity: 1 }],
      reason: "Return exempt item",
    }, 201);
    assert.equal(Number(refB.refund.taxMinor), 0);
    const revB = w.stripe.taxReversals.slice(reversalsBeforeB);
    assert.equal(revB.length, 2);
    const revBLines = revB.flatMap((r) => r.lines ?? []);
    assert.equal(revBLines.length, 2);
    assert.equal(revBLines.reduce((s, l) => s + l.amountMinor, 0), 1800);
    assert.equal(revBLines.reduce((s, l) => s + l.taxMinor, 0), 0);
    assert.ok(revBLines.every((l) => l.reference === ordB.taxReference && l.taxMinor === 0));

    // Partial refund 2: refund the taxable line A ($72 net, $7.20 tax). Tax reversal must reverse $7.20 tax.
    const reversalsBeforeA = w.stripe.taxReversals.length;
    const refA = await w.ok("POST", `/orders/${order.id}/refunds`, {
      refundLineItems: [{ lineItemId: ordA.id, quantity: 1 }],
      reason: "Return taxable item",
    }, 201);
    assert.equal(Number(refA.refund.taxMinor), 720);
    const revA = w.stripe.taxReversals.slice(reversalsBeforeA);
    assert.equal(revA.length, 1);
    assert.deepEqual(revA[0].lines, [{ reference: ordA.taxReference, amountMinor: 7200, taxMinor: 720 }]);

    const persistedRefunds = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id)));
    assert.ok(persistedRefunds.every((r) => Boolean(r.taxReversalId) && Boolean(r.taxReversalLegs?.every((leg) => leg.reversalId && leg.lines?.length))));

    const verified = await withTx(w.db, async (tx) => {
      const [locked] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).for("update");
      return reconcileTaxSplitFlag(tx, locked);
    }, { orgId });
    assert.deepEqual(verified, { verified: true, status: "verified", reason: "provider_per_line_reversals" });
    const [afterRecordedRefunds] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    assert.equal(afterRecordedRefunds.attentionReason, null, "committed provider per-line tax reversals verify the split and clear the flag");
  });

  test("pending sale calculation and uncommitted, flat, or mismatched reversals stay estimated until matching per-line reversals commit", async () => {
    await setProductCode("txcd_99999999");
    const { orgId } = w.shop;
    const rawCode = "GIFT-PEND-REV1-0001";
    await withTx(w.db, (tx) => issueGiftCard(tx, orgId, {
      initialMinor: 1000, currency: "CAD", codeSha256: codeHash("GIFTPENDREV10001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));

    const made = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [
          { merchandiseId: taxableVariant.gid, quantity: 1 },
          { merchandiseId: exemptVariant.gid, quantity: 1 },
        ],
        giftCardCodes: [rawCode],
        buyerIdentity: { email: "pending-sale@example.com", deliveryAddressPreferences: [{ deliveryAddress: ADDRESS }] },
      },
    });
    assert.deepEqual(made.userErrors, []);
    const started = await withOrg(orgId, () => startCheckout(w.db, { ...fakeDeps(w.stripe), stripe: w.stripe }, made.cart!.credentials.token, made.cart!.credentials.key));
    assert.equal(started.kind, "page");
    const [ck] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started.checkout.checkoutId)));
    assert.ok(ck.taxCalculationId, "local tax calculation reference exists");

    w.stripe.failRecordTax = true;
    try {
      const completed = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: ck.id, orgId, sessionId: ck.stripeSessionId!,
        amountTotal: Number(ck.totalMinor! - ck.giftCardMinor), paymentIntent: `pi_pend_sale_${randomUUID().slice(0, 8)}`, email: "pending-sale@example.com",
      }));
      await deliver(w.app, orgId, completed);
    } finally {
      w.stripe.failRecordTax = false;
    }
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, ck.id)));
    const [ckPending] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, ck.id)));
    assert.equal(ckPending.taxTransactionId, null, "sale transaction is still pending");
    const dbLines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    assert.ok(dbLines.every((l) => Boolean(l.taxReference)), "local tax references exist on every line");
    const ordB = dbLines.find((l) => l.variantId === exemptVariant.id)!;

    await w.ok("POST", `/orders/${order.id}/refunds`, {
      refundLineItems: [{ lineItemId: ordB.id, quantity: 1 }],
      reason: "Refund exempt item while sale is pending",
    }, 201);
    const [flaggedPending] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    assert.ok(flaggedPending.attentionReason?.split("; ").includes(TAX_SPLIT_FLAG), String(flaggedPending.attentionReason));
    const pendingAssessment = await withTx(w.db, (tx) => assessOrderTaxSplit(tx, flaggedPending), { orgId });
    assert.deepEqual(pendingAssessment, { verified: false, status: "estimated", reason: "mixed_taxable_and_exempt" });

    await w.db.update(checkouts).set({ taxTransactionId: "tax_sale_manual_commit" }).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, ck.id)));
    const noRevAssessment = await withTx(w.db, (tx) => assessOrderTaxSplit(tx, flaggedPending), { orgId });
    assert.equal(noRevAssessment.verified, false);
    assert.equal(noRevAssessment.status, "estimated");

    const refRows = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id)));
    for (const r of refRows) {
      await w.db.update(refunds).set({
        taxReversalId: `tax_rev_flat_${r.id}`,
        taxReversalLegs: [{ sourceEditId: null, transaction: "tax_sale_manual_commit", reversalId: `tax_rev_flat_${r.id}`, amountMinor: r.amountMinor.toString() }],
      }).where(and(eq(refunds.orgId, orgId), eq(refunds.id, r.id)));
    }
    const flatAssessment = await withTx(w.db, (tx) => assessOrderTaxSplit(tx, flaggedPending), { orgId });
    assert.equal(flatAssessment.verified, false);

    for (const r of refRows) {
      await w.db.update(refunds).set({
        taxReversalLegs: [{
          sourceEditId: null,
          transaction: "tax_sale_manual_commit",
          reversalId: `tax_rev_bad_${r.id}`,
          amountMinor: r.amountMinor.toString(),
          lines: [{ reference: ordB.taxReference!, amountMinor: Number(r.amountMinor) - 50, taxMinor: 50 }],
        }],
      }).where(and(eq(refunds.orgId, orgId), eq(refunds.id, r.id)));
    }
    const mismatchAssessment = await withTx(w.db, (tx) => assessOrderTaxSplit(tx, flaggedPending), { orgId });
    assert.equal(mismatchAssessment.verified, false);

    for (const r of refRows) {
      await w.db.update(refunds).set({
        taxReversalId: `tax_rev_exact_${r.id}`,
        taxReversalLegs: [{
          sourceEditId: null,
          transaction: "tax_sale_manual_commit",
          reversalId: `tax_rev_exact_${r.id}`,
          amountMinor: r.amountMinor.toString(),
          lines: [{ reference: ordB.taxReference!, amountMinor: Number(r.amountMinor), taxMinor: 0 }],
        }],
      }).where(and(eq(refunds.orgId, orgId), eq(refunds.id, r.id)));
    }
    const unverifiedAssessment = await withTx(w.db, (tx) => assessOrderTaxSplit(tx, flaggedPending), { orgId });
    assert.equal(unverifiedAssessment.verified, false);

    for (const r of refRows) {
      await w.db.update(refunds).set({
        taxReversalId: `tax_rev_exact_${r.id}`,
        taxReversalLegs: [{
          sourceEditId: null,
          transaction: "tax_sale_manual_commit",
          reversalId: `tax_rev_exact_${r.id}`,
          amountMinor: r.amountMinor.toString(),
          providerBreakdownVerified: true,
          lines: [{ reference: ordB.taxReference!, amountMinor: Number(r.amountMinor), taxMinor: 0 }],
        }],
      }).where(and(eq(refunds.orgId, orgId), eq(refunds.id, r.id)));
    }
    const reconciled = await withTx(w.db, async (tx) => {
      const [locked] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).for("update");
      return reconcileTaxSplitFlag(tx, locked);
    }, { orgId });
    assert.deepEqual(reconciled, { verified: true, status: "verified", reason: "provider_per_line_reversals" });
    const [cleared] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    assert.equal(cleared.attentionReason, null);
  });

  test("recordSaleTax automatically clears TAX_SPLIT_FLAG via settleRefundTax once verified per-line reversals commit", async () => {
    await setProductCode("txcd_99999999");
    const { orgId } = w.shop;
    const rawCode = "GIFT-AUTO-CLR1-0001";
    await withTx(w.db, (tx) => issueGiftCard(tx, orgId, {
      initialMinor: 1000, currency: "CAD", codeSha256: codeHash("GIFTAUTOCLR10001"), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUIDv7()));

    const made = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [
          { merchandiseId: taxableVariant.gid, quantity: 1 },
          { merchandiseId: exemptVariant.gid, quantity: 1 },
        ],
        giftCardCodes: [rawCode],
        buyerIdentity: { email: "auto-clear@example.com", deliveryAddressPreferences: [{ deliveryAddress: ADDRESS }] },
      },
    });
    assert.deepEqual(made.userErrors, []);
    const started = await withOrg(orgId, () => startCheckout(w.db, { ...fakeDeps(w.stripe), stripe: w.stripe }, made.cart!.credentials.token, made.cart!.credentials.key));
    assert.equal(started.kind, "page");
    const [ck] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started.checkout.checkoutId)));

    // Fail initial recordTax so sale is pending when the partial refund executes.
    w.stripe.failRecordTax = true;
    try {
      const completed = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: ck.id, orgId, sessionId: ck.stripeSessionId!,
        amountTotal: Number(ck.totalMinor! - ck.giftCardMinor), paymentIntent: `pi_auto_clr_${randomUUID().slice(0, 8)}`, email: "auto-clear@example.com",
      }));
      await deliver(w.app, orgId, completed);
    } finally {
      w.stripe.failRecordTax = false;
    }

    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, ck.id)));
    const dbLines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    const ordB = dbLines.find((l) => l.variantId === exemptVariant.id)!;

    await w.ok("POST", `/orders/${order.id}/refunds`, {
      refundLineItems: [{ lineItemId: ordB.id, quantity: 1 }],
      reason: "Partial exempt refund while sale transaction is pending",
    }, 201);
    const [flagged] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    assert.ok(flagged.attentionReason?.split("; ").includes(TAX_SPLIT_FLAG), `expected TAX_SPLIT_FLAG, got ${flagged.attentionReason}`);

    // Now recordSaleTax commits the sale AND triggers reverseRefundTax -> settleRefundTax, which MUST automatically clear TAX_SPLIT_FLAG!
    await withOrg(orgId, () => recordSaleTax(w.db, w.stripe, orgId, ck.id));
    const [afterAutoReconcile] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    assert.equal(afterAutoReconcile.attentionReason, null, "settleRefundTax must clear TAX_SPLIT_FLAG automatically once verified per-line reversal commits");
  });

  test("quoteTender with store-credit tender also sends txcd_00000000 for the non-taxable sibling", async () => {
    await setProductCode(null);
    const { orgId } = w.shop;
    const email = "credit-buyer@example.com";
    const createdCust = await w.ok("POST", "/customers", { email, firstName: "Ada", lastName: "Lovelace" }, 201);
    const custId = createdCust.id as string;
    const clientId = `vartax-sc-${randomUUID()}`;
    await w.db.insert(customerAccountClients).values({
      orgId, id: randomUUIDv7(), clientId, redirectUris: ["https://store.example.test/callback"],
    });
    const tokens = await withTx(w.db, (tx) => issueTokens(tx, orgId, custId, clientId, new Date(), "openid email customer-account-api:full", randomUUID()));
    await w.ok("POST", `/customers/${custId}/store-credit/credit`, {
      creditAmount: { amount: "15.00", currencyCode: "CAD" },
    }, 200);
    const made = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: [
          { merchandiseId: taxableVariant.gid, quantity: 1 },
          { merchandiseId: exemptVariant.gid, quantity: 1 },
        ],
        buyerIdentity: { email, customerAccessToken: tokens.accessToken, deliveryAddressPreferences: [{ deliveryAddress: ADDRESS }] },
      },
    });
    assert.deepEqual(made.userErrors, []);
    await w.db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, orgId), eq(carts.id, made.cart!.cart.id)));
    const beforeCalls = w.stripe.taxCalls.length;
    const started = await withOrg(orgId, () => startCheckout(w.db, { ...fakeDeps(w.stripe), stripe: w.stripe }, made.cart!.credentials.token, made.cart!.credentials.key));
    assert.equal(started.kind, "page");
    assert.equal(w.stripe.taxCalls.length, beforeCalls + 1);
    const calc = w.stripe.taxCalls.at(-1)!;
    const [ck] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started.checkout.checkoutId)));
    const snap = ck.lines as SnapshotLine[];
    const lineA = calc.line_items!.find((l) => l.reference === snap.find((s) => s.variantId === taxableVariant.id)!.lineId)!;
    const lineB = calc.line_items!.find((l) => l.reference === snap.find((s) => s.variantId === exemptVariant.id)!.lineId)!;
    assert.equal("tax_code" in lineA, false);
    assert.equal(lineB.tax_code, NON_TAXABLE_STRIPE_TAX_CODE);
    // 10% of (8000 + 500 shipping) = 850 (not 1050!).
    assert.equal(ck.taxMinor, 850n);
  });

  test("direct edit, staged edit, and draft order quote non-taxable sibling with txcd_00000000 ($0 tax)", async () => {
    await setProductCode("txcd_35010000");
    const { orgId } = w.shop;

    // Draft order with mixed sibling variants
    const draftCallsBefore = w.stripe.taxCalls.length;
    const draft = await w.ok("POST", "/draft-orders", {
      email: "draft-mixed@example.com",
      lines: [
        { variantId: taxableVariant.id, quantity: 1 },
        { variantId: exemptVariant.id, quantity: 1 },
      ],
      shippingAddress: ADDRESS,
    }, 201);
    assert.equal(w.stripe.taxCalls.length, draftCallsBefore + 1);
    const draftCalc = w.stripe.taxCalls.at(-1)!.line_items!;
    assert.deepEqual(draftCalc.map((l) => l.tax_code), ["txcd_35010000", NON_TAXABLE_STRIPE_TAX_CODE]);
    assert.equal(Number(draft.draftOrder.totals.taxMinor), 800);

    // Direct order edit adding non-taxable variant B -> txcd_00000000, $0 tax added
    const order = await w.place([{ variant: taxableVariant, quantity: 1 }], { tax: 850, shippingTax: 50 });
    const editCallsBefore = w.stripe.taxCalls.length;
    const edited = await withOrg(orgId, () => editOrder(w.db, w.stripe, orgId, order.id, {
      by: "admin", note: null, ops: [{ op: "add", variantId: exemptVariant.id, quantity: 1 }],
    }, new Date()));
    assert.equal(w.stripe.taxCalls.length, editCallsBefore + 1);
    assert.deepEqual(w.stripe.taxCalls.at(-1)!.line_items!.map((l) => l.tax_code), [NON_TAXABLE_STRIPE_TAX_CODE]);
    assert.equal(edited.edit.taxDifferenceMinor, 0n);

    // Staged order edit adding non-taxable variant B -> txcd_00000000, $0 tax added
    const order2 = await w.place([{ variant: taxableVariant, quantity: 1 }], { tax: 850, shippingTax: 50 });
    const { calculatedOrder } = await w.ok("POST", `/orders/${order2.number}/edit-sessions`, { by: "admin" }, 201);
    const stagedBefore = w.stripe.taxCalls.length;
    const added = await w.ok("POST", `/edit-sessions/${calculatedOrder.id}/variants`, { variantId: exemptVariant.id, quantity: 1 }, 201);
    assert.equal(w.stripe.taxCalls.length, stagedBefore + 1);
    assert.deepEqual(w.stripe.taxCalls.at(-1)!.line_items!.map((l) => l.tax_code), [NON_TAXABLE_STRIPE_TAX_CODE]);
    assert.equal(added.calculatedOrder.totals.taxDifferenceMinor, "0");
  });
});

describe("agent checkout with mixed taxable and non-taxable sibling variants", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => {
    h = await agentHarness("agmixtax", { taxMode: "stripe_tax" });
    const { orgId } = h.shop;
    h.stripe.taxRateBps = 1000;
    const [prod] = await h.t.db.select({ id: products.id }).from(products).where(and(eq(products.orgId, orgId), eq(products.handle, "tee")));
    await h.t.db.update(products).set({ taxCode: "txcd_99999999" }).where(and(eq(products.orgId, orgId), eq(products.id, prod.id)));
    await h.t.db.update(variants).set({ priceMinor: 8000n, taxable: true }).where(and(eq(variants.orgId, orgId), eq(variants.id, h.shop.A.id)));
    await h.t.db.update(variants).set({ priceMinor: 2000n, taxable: false }).where(and(eq(variants.orgId, orgId), eq(variants.id, h.shop.B.id)));
  });
  after(async () => { await h.close(); });

  test("UCP open quote and completion both pass txcd_00000000 for the non-taxable sibling and charge matching tax", async () => {
    const created = (await h.ucp("create_checkout", {
      checkout: {
        line_items: [
          { item: { id: h.shop.A.gid }, quantity: 1 },
          { item: { id: h.shop.B.gid }, quantity: 1 },
        ],
        buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace" },
        fulfillment: { methods: [{ type: "shipping", destinations: [UCP_ADDRESS], selected_destination_id: "dest_1" }] },
      },
    })).out;
    assert.equal(created.status, "ready_for_complete", JSON.stringify(created));
    // 10% of (8000 taxable + 500 shipping) = 850 (2000 non-taxable gets 0 tax); total = 10000 + 500 + 850 = 11350.
    assert.equal(created.totals.find((x: { type: string }) => x.type === "tax")?.amount, 850);
    assert.equal(created.totals.find((x: { type: string }) => x.type === "total")?.amount, 11350);
    const byAmount = (items: { amount: number; tax_code?: string }[]) =>
      items.map((l) => [l.amount, l.tax_code] as const).sort((a, b) => b[0] - a[0]);
    const openLines = h.stripe.taxCalls.at(-1)!.line_items!;
    assert.deepEqual(byAmount(openLines), [[8000, "txcd_99999999"], [2000, NON_TAXABLE_STRIPE_TAX_CODE]]);

    const done = (await h.ucpComplete(created.id, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa99")).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    const completeLines = h.stripe.taxCalls.at(-1)!.line_items!;
    assert.deepEqual(byAmount(completeLines), [[8000, "txcd_99999999"], [2000, NON_TAXABLE_STRIPE_TAX_CODE]]);
    assert.equal(h.stripe.paymentIntentCalls.at(-1)!.params.amount, 11350);

    const [order] = await h.t.db.select().from(orders)
      .where(and(eq(orders.orgId, h.shop.orgId), eq(orders.stripePaymentIntentId, h.stripe.paymentIntentCalls.at(-1)!.result.id)));
    const dbLines = await h.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, h.shop.orgId), eq(orderLines.orderId, order.id)));
    assert.equal(dbLines.find((l) => l.variantId === h.shop.A.id)!.taxMinor, 800n);
    assert.equal(dbLines.find((l) => l.variantId === h.shop.B.id)!.taxMinor, 0n);
  });
});

for (const provider of ["avalara", "anrok"] as const) {
  test(`${provider} charges $0 tax on non-taxable lines while taxing taxable sibling lines`, async (t: TestContext) => {
    const fake = provider === "avalara" ? new FakeAvalara() : new FakeAnrok();
    const url = await fake.start();
    t.after(() => fake.stop());
    const tax = fake instanceof FakeAvalara
      ? avalaraTaxProvider({ ...fake.credentials, environment: "sandbox" }, { baseUrl: url, env: {} })
      : anrokTaxProvider({ ...fake.credentials, environment: "sandbox" }, { baseUrl: url, env: {} });
    const sent: Record<string, unknown>[] = [];
    const origFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (target: string, init?: RequestInit) => {
      if (typeof init?.body === "string") sent.push(JSON.parse(init.body) as Record<string, unknown>);
      return origFetch(target, init);
    });
    const res = await tax.calculateTax({
      key: randomUUID(), scope: "mixed", currency: "USD", shippingMinor: 0n, exempt: false,
      address: { country: "US", state: "NY", postalCode: "10001", city: "New York", line1: "1 Main", line2: null },
      lines: [
        { reference: "taxable", quantity: 1, amountMinor: 8000n, taxCode: "P0000000" },
        { reference: "exempt", quantity: 1, amountMinor: 2000n, taxable: false, taxCode: NON_TAXABLE_STRIPE_TAX_CODE },
      ],
    }, { timeoutMs: 2000, retries: 1 });
    assert.ok(res.ok);
    assert.equal(res.value.taxMinor, 800n);
    assert.deepEqual(res.value.lineTaxes, { taxable: 800n, exempt: 0n });
    if (provider === "avalara") {
      const sentLines = sent.at(-1)!.lines as Record<string, unknown>[];
      assert.deepEqual(sentLines.map((l) => [l.number, l.taxCode]), [["taxable", "P0000000"], ["exempt", "NT"]]);
    } else {
      const sentItems = sent.at(-1)!.lineItems as Record<string, unknown>[];
      assert.deepEqual(sentItems.map((l) => l.id), ["taxable"]);
    }
  });
}

describe("targeted discount allocation and mixed-tax split honesty in Stripe Tax Checkout", () => {
  type ProductFixture = { productId: string; variant: { id: string; gid: string; title: string } };

  async function seedProduct(
    w: OrderWorld,
    opts: { title: string; handle: string; priceMinor: bigint; taxable: boolean; taxCode: string | null; requiresShipping?: boolean },
  ): Promise<ProductFixture> {
    const productId = randomUUIDv7();
    const variantId = randomUUIDv7();
    const legacyProductId = BigInt(Math.floor(Math.random() * 1_000_000_000) + 10_000);
    const legacyVariantId = legacyProductId + 1n;
    await w.db.insert(products).values({
      orgId: w.shop.orgId,
      id: productId,
      legacyId: legacyProductId,
      handle: opts.handle,
      title: opts.title,
      status: "active",
      taxCode: opts.taxCode,
    });
    await w.db.insert(variants).values({
      orgId: w.shop.orgId,
      id: variantId,
      legacyId: legacyVariantId,
      productId,
      title: "Default Title",
      position: 1,
      priceMinor: opts.priceMinor,
      currency: "CAD",
      taxable: opts.taxable,
      requiresShipping: opts.requiresShipping ?? false,
      inventoryTracked: true,
    });
    await w.db.insert(inventoryLevels).values({
      orgId: w.shop.orgId,
      variantId,
      locationId: w.shop.locationId,
      onHand: 100,
      committed: 0,
      reserved: 0,
    });
    return { productId, variant: { id: variantId, gid: `gid://shopify/ProductVariant/${legacyVariantId}`, title: "Default Title" } };
  }

  test("$10 targeted fixed and 20% targeted percentage discounts preserve exact taxable base on Stripe Checkout (tax-exclusive and tax-inclusive) and agree end-to-end", async () => {
    for (const pricesIncludeTax of [false, true] as const) {
      const w = await orderWorld(pricesIncludeTax ? "targdisc_inc" : "targdisc_exc", { stockA: 20 });
      try {
        const { orgId } = w.shop;
        await w.db.update(shops).set({
          taxMode: "stripe_tax",
          pricesIncludeTax,
          flatShippingMinor: 0n,
          ianaTimezone: "UTC",
        }).where(eq(shops.orgId, orgId));

        const priceA = pricesIncludeTax ? 5500n : 5000n;
        const fixedOff = pricesIncludeTax ? 1100n : 1000n;
        const prodA = await seedProduct(w, { title: "Taxable Jacket", handle: "taxable-jacket", priceMinor: priceA, taxable: true, taxCode: "txcd_99999999" });
        const prodB = await seedProduct(w, { title: "Exempt Book", handle: "exempt-book", priceMinor: 5000n, taxable: false, taxCode: null });

        await w.db.insert(discountCodes).values([
          { orgId, id: randomUUIDv7(), code: "FIX_A", kind: "fixed_amount", amountOffMinor: fixedOff, currency: "CAD", appliesTo: "products", productIds: [prodA.productId] },
          { orgId, id: randomUUIDv7(), code: "FIX_B", kind: "fixed_amount", amountOffMinor: 1000n, currency: "CAD", appliesTo: "products", productIds: [prodB.productId] },
          { orgId, id: randomUUIDv7(), code: "PCT_A", kind: "percentage", percentOff: "20.00", appliesTo: "products", productIds: [prodA.productId] },
          { orgId, id: randomUUIDv7(), code: "PCT_B", kind: "percentage", percentOff: "20.00", appliesTo: "products", productIds: [prodB.productId] },
        ]);

        const app = testApp(w.db, fakeDeps(w.stripe));
        const cases = [
          { code: "FIX_A", expectedA: Number(priceA - fixedOff), expectedB: 5000, expectedTaxA: 400, expectedTaxableSales: 4000 },
          { code: "FIX_B", expectedA: Number(priceA), expectedB: 4000, expectedTaxA: 500, expectedTaxableSales: 5000 },
          { code: "PCT_A", expectedA: Number(priceA - (priceA * 20n) / 100n), expectedB: 5000, expectedTaxA: 400, expectedTaxableSales: 4000 },
          { code: "PCT_B", expectedA: Number(priceA), expectedB: 4000, expectedTaxA: 500, expectedTaxableSales: 5000 },
        ];

        let expectedCumTaxableSales = 0;
        let expectedCumTax = 0;
        let seq = 0;

        for (const tc of cases) {
          const couponsBefore = w.stripe.coupons.length;
          const started = await beginCheckout(app, w.shop, w.stripe, [
            { variant: prodA.variant, quantity: 1 },
            { variant: prodB.variant, quantity: 1 },
          ], [tc.code], `targeted-${++seq}@example.com`);

          assert.equal(w.stripe.coupons.length, couponsBefore, `${tc.code}: must not create an unrestricted session coupon`);
          assert.equal(started.session.params.discounts, undefined, `${tc.code}: session must not attach a coupon`);
          assert.deepEqual(started.session.params.automatic_tax, { enabled: true });

          const snap = started.checkout.lines as SnapshotLine[];
          const snapA = snap.find((l) => l.variantId === prodA.variant.id)!;
          const snapB = snap.find((l) => l.variantId === prodB.variant.id)!;
          const itemA = started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snapA.lineId)!;
          const itemB = started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snapB.lineId)!;

          assert.equal(itemA.quantity, 1);
          assert.equal(itemB.quantity, 1);
          assert.equal(itemA.price_data!.unit_amount, tc.expectedA, `${tc.code}: Stripe net amount for taxable A`);
          assert.equal(itemB.price_data!.unit_amount, tc.expectedB, `${tc.code}: Stripe net amount for exempt B`);
          assert.equal(itemA.price_data!.tax_behavior, pricesIncludeTax ? "inclusive" : "exclusive");
          assert.equal(itemB.price_data!.tax_behavior, pricesIncludeTax ? "inclusive" : "exclusive");
          assert.equal(itemA.price_data!.product_data!.tax_code, "txcd_99999999");
          assert.equal(itemB.price_data!.product_data!.tax_code, NON_TAXABLE_STRIPE_TAX_CODE);

          const stripeLineSum = started.session.params.line_items!.reduce((s, i) => s + i.quantity! * i.price_data!.unit_amount!, 0);
          assert.equal(BigInt(stripeLineSum), started.checkout.subtotalMinor - started.checkout.discountMinor);

          const amountTotal = pricesIncludeTax ? stripeLineSum : stripeLineSum + tc.expectedTaxA;
          const session = sessionObject({
            checkoutId: started.checkout.id,
            orgId,
            sessionId: started.sessionId,
            amountTotal,
            paymentIntent: `pi_targ_${pricesIncludeTax ? "inc" : "exc"}_${seq}`,
            tax: { amount: tc.expectedTaxA },
            shipping: { amount: 0, tax: 0 },
            address: { country: "CA", state: "ON", postalCode: "M5V 2T6" },
          });
          const done = stripeEvent("checkout.session.completed", {
            ...session,
            line_items: {
              has_more: false,
              data: [
                { metadata: { cart_line_id: snapA.lineId }, amount_tax: tc.expectedTaxA },
                { metadata: { cart_line_id: snapB.lineId }, amount_tax: 0 },
              ],
            },
          });
          assert.equal((await deliver(w.app, orgId, done)).status, 200);

          const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, started.checkout.id)));
          const dbLines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
          const ordA = dbLines.find((l) => l.variantId === prodA.variant.id)!;
          const ordB = dbLines.find((l) => l.variantId === prodB.variant.id)!;
          assert.equal(ordA.taxMinor, BigInt(tc.expectedTaxA));
          assert.equal(ordB.taxMinor, 0n);
          assert.equal(ordA.unitPriceMinor * BigInt(ordA.quantity) - ordA.discountMinor, BigInt(tc.expectedTaxableSales));
          assert.equal(ordB.unitPriceMinor * BigInt(ordB.quantity) - ordB.discountMinor, BigInt(tc.expectedB));

          expectedCumTaxableSales += tc.expectedTaxableSales;
          expectedCumTax += tc.expectedTaxA;

          const repBeforeRefund = await withOrg(orgId, () => taxLiability(w.db, orgId, parseRange(() => undefined, "UTC")));
          assert.equal(repBeforeRefund.totals[0].taxableSalesMinor, expectedCumTaxableSales);
          assert.equal(repBeforeRefund.totals[0].netTaxLiabilityMinor, expectedCumTax);

          if (tc.code === "FIX_A") {
            const refB = await w.ok("POST", `/orders/${order.id}/refunds`, {
              refundLineItems: [{ lineItemId: ordB.id, quantity: 1 }],
              reason: "Refund exempt product separately",
            }, 201);
            assert.equal(Number(refB.refund.taxMinor), 0);

            const [flaggedOrder] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
            assert.ok(flaggedOrder.attentionReason?.split("; ").includes(TAX_SPLIT_FLAG), String(flaggedOrder.attentionReason));

            const repAfterB = await withOrg(orgId, () => taxLiability(w.db, orgId, parseRange(() => undefined, "UTC")));
            assert.equal(repAfterB.totals[0].taxableSalesMinor, expectedCumTaxableSales);
            assert.equal(repAfterB.totals[0].netTaxLiabilityMinor, expectedCumTax);

            const refA = await w.ok("POST", `/orders/${order.id}/refunds`, {
              refundLineItems: [{ lineItemId: ordA.id, quantity: 1 }],
              reason: "Refund taxable product separately",
            }, 201);
            assert.equal(Number(refA.refund.taxMinor), tc.expectedTaxA);

            expectedCumTaxableSales -= tc.expectedTaxableSales;
            expectedCumTax -= tc.expectedTaxA;
            const repAfterA = await withOrg(orgId, () => taxLiability(w.db, orgId, parseRange(() => undefined, "UTC")));
            assert.equal(repAfterA.totals[0].taxableSalesMinor, expectedCumTaxableSales);
            assert.equal(repAfterA.totals[0].netTaxLiabilityMinor, expectedCumTax);
          }
        }
      } finally {
        await settleBackgroundEmails();
        await w.done();
      }
    }
  });

  test("mixed tax rates and multi-quantity indivisible discounts conserve exact cents across Wasm, Stripe Checkout, order lines, and tax report", async () => {
    const w = await orderWorld("mixedrate_indiv", { stockA: 20 });
    try {
      const { orgId } = w.shop;
      await w.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n, ianaTimezone: "UTC" }).where(eq(shops.orgId, orgId));

      const prodA = await seedProduct(w, { title: "Standard Rate Mug", handle: "std-mug", priceMinor: 1000n, taxable: true, taxCode: "txcd_99999999" });
      const prodB = await seedProduct(w, { title: "Reduced Rate Food", handle: "red-food", priceMinor: 2000n, taxable: true, taxCode: "txcd_40030001" });
      await w.db.insert(discountCodes).values({
        orgId,
        id: randomUUIDv7(),
        code: "ONE_OFF_A",
        kind: "fixed_amount",
        amountOffMinor: 100n,
        currency: "CAD",
        appliesTo: "products",
        productIds: [prodA.productId],
      });

      const app = testApp(w.db, fakeDeps(w.stripe));
      const couponsBefore = w.stripe.coupons.length;
      const started = await beginCheckout(app, w.shop, w.stripe, [
        { variant: prodA.variant, quantity: 3 },
        { variant: prodB.variant, quantity: 1 },
      ], ["ONE_OFF_A"], "indiv@example.com");

      assert.equal(w.stripe.coupons.length, couponsBefore);
      assert.equal(started.session.params.discounts, undefined);

      const snap = started.checkout.lines as SnapshotLine[];
      const snapA = snap.find((l) => l.variantId === prodA.variant.id)!;
      const snapB = snap.find((l) => l.variantId === prodB.variant.id)!;
      const itemA = started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snapA.lineId)!;
      const itemB = started.session.params.line_items!.find((i) => i.metadata?.cart_line_id === snapB.lineId)!;

      assert.deepEqual([itemA.quantity, itemA.price_data!.unit_amount, itemA.price_data!.product_data!.tax_code], [1, 2900, "txcd_99999999"]);
      assert.deepEqual([itemB.quantity, itemB.price_data!.unit_amount, itemB.price_data!.product_data!.tax_code], [1, 2000, "txcd_40030001"]);
      const stripeSum = started.session.params.line_items!.reduce((s, i) => s + i.quantity! * i.price_data!.unit_amount!, 0);
      assert.equal(BigInt(stripeSum), 4900n);
      assert.equal(BigInt(stripeSum), started.checkout.subtotalMinor - started.checkout.discountMinor);

      const session = sessionObject({
        checkoutId: started.checkout.id,
        orgId,
        sessionId: started.sessionId,
        amountTotal: 4900 + 290 + 100,
        paymentIntent: "pi_mixedrate_indiv",
        tax: { amount: 390 },
        shipping: { amount: 0, tax: 0 },
        address: { country: "CA", state: "ON", postalCode: "M5V 2T6" },
      });
      const done = stripeEvent("checkout.session.completed", {
        ...session,
        line_items: {
          has_more: false,
          data: [
            { metadata: { cart_line_id: snapA.lineId }, amount_tax: 290 },
            { metadata: { cart_line_id: snapB.lineId }, amount_tax: 100 },
          ],
        },
      });
      assert.equal((await deliver(w.app, orgId, done)).status, 200);

      const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, started.checkout.id)));
      const dbLines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
      const ordA = dbLines.find((l) => l.variantId === prodA.variant.id)!;
      const ordB = dbLines.find((l) => l.variantId === prodB.variant.id)!;
      assert.equal(ordA.quantity, 3);
      assert.equal(ordA.unitPriceMinor * BigInt(ordA.quantity) - ordA.discountMinor, 2900n);
      assert.equal(ordA.taxMinor, 290n);
      assert.equal(ordB.unitPriceMinor * BigInt(ordB.quantity) - ordB.discountMinor, 2000n);
      assert.equal(ordB.taxMinor, 100n);

      const rep = await withOrg(orgId, () => taxLiability(w.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(rep.totals[0].taxableSalesMinor, 4900);
      assert.equal(rep.totals[0].grossTaxMinor, 390);
      assert.equal(rep.totals[0].netTaxLiabilityMinor, 390);

      await w.ok("POST", `/orders/${order.id}/refunds`, {
        refundLineItems: [{ lineItemId: ordB.id, quantity: 1 }],
        reason: "Refund reduced-rate line",
      }, 201);
      const [afterRefund] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
      assert.ok(afterRefund.attentionReason?.split("; ").includes(TAX_SPLIT_FLAG), String(afterRefund.attentionReason));

      const repAfter = await withOrg(orgId, () => taxLiability(w.db, orgId, parseRange(() => undefined, "UTC")));
      assert.equal(repAfter.totals[0].taxableSalesMinor, 2900);
      assert.equal(repAfter.totals[0].netTaxLiabilityMinor, 290);
      assert.equal(repAfter.totals[0].effectiveRateBps, 1000);
    } finally {
      await settleBackgroundEmails();
      await w.done();
    }
  });

  test("$80 taxable ($8 tax) + $20 exempt ($0 tax) on automatic Stripe Tax checkout is NOT marked verified on partial refund", async () => {
    const w = await orderWorld("mixed8020", { stockA: 20 });
    try {
      const { orgId } = w.shop;
      await w.db.update(shops).set({ taxMode: "stripe_tax", flatShippingMinor: 0n }).where(eq(shops.orgId, orgId));
      const prodA = await seedProduct(w, { title: "Taxable Coat", handle: "taxable-coat", priceMinor: 8000n, taxable: true, taxCode: "txcd_99999999" });
      const prodB = await seedProduct(w, { title: "Exempt Booklet", handle: "exempt-booklet", priceMinor: 2000n, taxable: false, taxCode: null });

      const app = testApp(w.db, fakeDeps(w.stripe));
      const started = await beginCheckout(app, w.shop, w.stripe, [
        { variant: prodA.variant, quantity: 1 },
        { variant: prodB.variant, quantity: 1 },
      ], [], "mixed8020@example.com");
      const snap = started.checkout.lines as SnapshotLine[];
      const snapA = snap.find((l) => l.variantId === prodA.variant.id)!;
      const snapB = snap.find((l) => l.variantId === prodB.variant.id)!;

      const session = sessionObject({
        checkoutId: started.checkout.id,
        orgId,
        sessionId: started.sessionId,
        amountTotal: 10800,
        paymentIntent: "pi_mixed_80_20",
        tax: { amount: 800 },
        shipping: { amount: 0, tax: 0 },
      });
      const done = stripeEvent("checkout.session.completed", {
        ...session,
        line_items: {
          has_more: false,
          data: [
            { metadata: { cart_line_id: snapA.lineId }, amount_tax: 800 },
            { metadata: { cart_line_id: snapB.lineId }, amount_tax: 0 },
          ],
        },
      });
      assert.equal((await deliver(w.app, orgId, done)).status, 200);

      const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, started.checkout.id)));
      const dbLines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
      const ordB = dbLines.find((l) => l.variantId === prodB.variant.id)!;
      assert.equal(order.attentionReason, null);

      await w.ok("POST", `/orders/${order.id}/refunds`, {
        refundLineItems: [{ lineItemId: ordB.id, quantity: 1 }],
        reason: "Refund exempt $20 item",
      }, 201);

      const [flagged] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
      assert.ok(flagged.attentionReason?.split("; ").includes(TAX_SPLIT_FLAG), String(flagged.attentionReason));
    } finally {
      await settleBackgroundEmails();
      await w.done();
    }
  });
});
