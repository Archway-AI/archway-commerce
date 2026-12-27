import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { derivedLegacyId, parseMoneyToMinor } from "../../admin-graphql/gids.ts";
import { deliver, fakeDeps, FakeStripe, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../../checkout/test-support.ts";
import { createSession } from "../../checkout/core.ts";
import { withTx } from "../../db/client.ts";
import { withOrg } from "../../db/org-scope.ts";
import { orderLines, orders, refunds, shopSettingsRows, variants } from "../../db/schema.ts";
import { createFulfillment, createInput } from "../../fulfillment/service.ts";
import { withLandedCostPort } from "../../landed-cost/provider.ts";
import { paidDdp, payDdpCart, zonosCart } from "../../landed-cost/test-support.ts";
import { sweepLandedCost } from "../../landed-cost/worker.ts";
import { sumMinor } from "../../money/money.ts";
import { cancelInput, cancelOrderNow } from "../../orders/cancel.ts";
import { refundOrder } from "../../orders/refund.ts";
import { assertMatchesSample } from "./contract-support.ts";
import { renderPayload } from "./render.ts";
import "./orders.ts";

type Json = Record<string, any>;

const minor = (amount: string, currency: string): bigint => {
  const value = parseMoneyToMinor(amount, currency);
  assert.ok(value !== null, `invalid money ${amount} (${currency})`);
  return value;
};

const ORDER_ALLOW = {
  emptyOk: {
    discount_codes: "fixture orders carry no discount codes",
    discount_applications: "fixture orders carry no discounts",
    fulfillments: "unfulfilled orders have no fulfillments",
    refunds: "unrefunded orders have no refunds",
    "line_items[].attributed_staffs": "online checkouts have no POS staff",
    "line_items[].discount_allocations": "fixture orders carry no discounts",
    tax_lines: "zero-tax orders have no tax lines",
  },
  skip: {
    customer: "guest checkout may omit customer profile fields",
  },
};

const REFUND_ALLOW = {
  emptyOk: {
    refund_line_items: "order-level cancellation refunds have no refund lines",
    "refund_line_items[].line_item.discount_allocations": "fixture orders carry no discounts",
    transactions: "refund may carry no tender rows when omitted",
  },
};

async function renderOrder(db: Awaited<ReturnType<typeof testDatabase>>["db"], order: typeof orders.$inferSelect, topic = "orders/paid"): Promise<Json> {
  return (await renderPayload(
    { db, orgId: order.orgId, topic, shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() },
    { id: String(order.legacyId) },
  )) as Json;
}

async function renderRefund(db: Awaited<ReturnType<typeof testDatabase>>["db"], order: typeof orders.$inferSelect, refundId: string): Promise<Json> {
  return (await renderPayload(
    { db, orgId: order.orgId, topic: "refunds/create", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() },
    { id: String(order.legacyId), refundId },
  )) as Json;
}

describe("Shopify order & refund webhook DDP duties and tip serialization", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("shopify_duties_tips"); });
  after(() => t.drop());

  test("orders/paid serializes persisted tip_minor into total_tip_received without inflating subtotals", async () => {
    const { db } = t;
    const shop = await seedShop(db, { stockA: 2 });
    const stripe = new FakeStripe();
    const deps = fakeDeps(stripe, { paymentsShop: shop.orgId });
    await db.insert(shopSettingsRows).values({ orgId: shop.orgId, settings: { "checkout.tippingEnabled": "true", "checkout.tippingCustomEnabled": "true" } });
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "tip@example.com");
    const created = await withOrg(shop.orgId, () => createSession(db, deps, { ...cart, tip: { minor: 500 } }));
    assert.equal(created.kind, "payment");
    const session = sessionObject({ orgId: shop.orgId, checkoutId: created.checkout.checkoutId, sessionId: created.sessionId, amountTotal: Number(created.checkout.totalMinor) });
    const delivered = await deliver(testApp(db, deps), shop.orgId, stripeEvent("checkout.session.completed", session));
    assert.equal(delivered.status, 200);
    const [order] = await db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.equal(order.tipMinor, 500n);

    const body = await renderOrder(db, order, "orders/paid");
    assertMatchesSample("orders/paid", body, ORDER_ALLOW);
    assert.equal(body.total_tip_received, "5.00");
    assert.equal(body.original_total_duties_set, null);
    assert.equal(body.current_total_duties_set, null);
    assert.equal(body.original_total_additional_fees_set, null);
    assert.equal(body.current_total_additional_fees_set, null);
    assert.equal(body.subtotal_price, "20.00");
    assert.equal(body.current_subtotal_price, "20.00");
    assert.equal(body.total_shipping_price_set.presentment_money.amount, "5.00");
    assert.equal(body.total_price, "30.00");
    assert.equal(body.current_total_price, "30.00");
    assert.deepEqual(body.line_items[0].duties, []);
  });

  test("duties retain the quoted destination code and origin through catalog changes", async () => {
    const { db } = t;
    const fixture = await zonosCart(db, 2);
    const own = eq(variants.orgId, fixture.shop.orgId);
    await db.update(variants).set({ countryHsCodes: { CA: "6109100010" } }).where(own);
    const { order } = await payDdpCart(db, fixture);
    await db.update(variants).set({ countryHsCodes: {}, hsCode: "620910", countryOfOrigin: "GB" }).where(own);
    const body = await withOrg(order.orgId, () => renderOrder(db, order));
    const [duty] = body.line_items[0].duties;
    assert.equal(duty.harmonized_system_code, "6109100010");
    assert.equal(duty.country_code_of_origin, "US");
  });

  test("DDP order serializes line duties, order duties, import tax, customs fee, and exact partial/full refund reductions", async () => {
    const { db } = t;
    const { order, port, stripe } = await paidDdp(db, 2);
    const { orgId, id } = order;
    const [line] = await db.select().from(orderLines).where(eq(orderLines.orderId, id));
    const expectedLineDutyId = Number(derivedLegacyId(`duty:${line.id}`));

    // 1. Initial paid DDP order payload.
    const initial = await renderOrder(db, order, "orders/paid");
    assertMatchesSample("orders/paid", initial, ORDER_ALLOW);
    assert.equal(initial.duties_included, false);
    assert.equal(initial.total_tip_received, "0.00");
    assert.equal(initial.original_total_duties_set.presentment_money.amount, "7.20");
    assert.equal(initial.current_total_duties_set.presentment_money.amount, "7.20");
    assert.equal(initial.original_total_additional_fees_set.presentment_money.amount, "3.00");
    assert.equal(initial.current_total_additional_fees_set.presentment_money.amount, "3.00");
    assert.equal(initial.total_tax, "2.36");
    assert.equal(initial.current_total_tax, "2.36");
    assert.equal(initial.tax_lines.length, 1);
    assert.equal(initial.tax_lines[0].title, "Import tax");
    assert.equal(initial.tax_lines[0].price, "2.36");
    // Subtotal must NOT be inflated by landed cost components.
    assert.equal(initial.subtotal_price, "40.00");
    assert.equal(initial.current_subtotal_price, "40.00");
    // Line item carries its duty entry with HS code, country of origin, duty money, and import tax line.
    assert.equal(initial.line_items[0].duties.length, 1);
    assert.equal(initial.line_items[0].duties[0].id, expectedLineDutyId);
    assert.equal(initial.line_items[0].duties[0].harmonized_system_code, "610910");
    assert.equal(initial.line_items[0].duties[0].country_code_of_origin, "US");
    assert.equal(initial.line_items[0].duties[0].presentment_money.amount, "7.20");
    assert.equal(initial.line_items[0].duties[0].tax_lines[0].title, "Import tax");
    assert.equal(initial.line_items[0].duties[0].tax_lines[0].price, "2.36");

    // Exact order-level accounting identity: subtotal + shipping + tax + duties + additional_fees + tip == total.
    const checkSum = (o: Json) => {
      const cur = o.currency;
      const parts = sumMinor([
        minor(o.current_subtotal_price, cur),
        minor(o.current_shipping_price_set.presentment_money.amount, cur),
        minor(o.current_total_tax, cur),
        o.current_total_duties_set ? minor(o.current_total_duties_set.presentment_money.amount, cur) : 0n,
        o.current_total_additional_fees_set ? minor(o.current_total_additional_fees_set.presentment_money.amount, cur) : 0n,
        minor(o.total_tip_received, cur),
      ]);
      assert.equal(parts, minor(o.current_total_price, cur));
    };
    checkSum(initial);

    // 2. Ship order and refund 1 unit (line $20.00 + duty $3.60 + import tax $1.18 = $24.78; brokerage $3.00 kept).
    await withLandedCostPort(port, () => sweepLandedCost(db, orgId));
    await withTx(db, (tx) => createFulfillment(tx, orgId, id, createInput({}), new Date(), randomUUIDv7()));
    const one = { idOrNumber: id, refundLineItems: [{ lineItemId: line.id, quantity: 1, restockType: "RETURN" as const, locationId: null }] };
    await refundOrder(db, stripe, orgId, randomUUIDv7(), one, true);
    const [partialRefundRow] = await db.select().from(refunds).where(eq(refunds.orderId, id));

    const refundBody = await renderRefund(db, order, partialRefundRow.id);
    assertMatchesSample("refunds/create", refundBody, REFUND_ALLOW);
    assert.equal(refundBody.total_duties_set.presentment_money.amount, "3.60");
    assert.deepEqual(refundBody.duties.map((d: Json) => [d.duty_id, d.amount_set.presentment_money.amount]), [[expectedLineDutyId, "3.60"]]);
    // Refunded duty is in total_duties_set and import tax is in tax_amount; zero bogus subtotal discrepancy.
    assert.deepEqual(
      refundBody.order_adjustments.map((a: Json) => [a.kind, a.amount, a.tax_amount]),
      [["refund_discrepancy", "0.00", "-1.18"]],
    );

    const [afterPartialRow] = await db.select().from(orders).where(eq(orders.id, id));
    const afterPartial = await renderOrder(db, afterPartialRow, "orders/updated");
    assertMatchesSample("orders/updated", afterPartial, ORDER_ALLOW);
    assert.equal(afterPartial.original_total_duties_set.presentment_money.amount, "7.20");
    assert.equal(afterPartial.current_total_duties_set.presentment_money.amount, "3.60");
    assert.equal(afterPartial.current_total_tax, "1.18");
    assert.equal(afterPartial.current_total_additional_fees_set.presentment_money.amount, "3.00");
    assert.equal(afterPartial.current_subtotal_price, "20.00");
    checkSum(afterPartial);

    // 3. A failed refund row carrying landed cost amounts must NOT reduce current_total_duties_set / tax / fees.
    await db.insert(refunds).values({
      orgId, id: randomUUIDv7(), orderId: id, amountMinor: 500n, shippingMinor: 0n, taxMinor: 0n,
      dutyMinor: 360n, importTaxMinor: 118n, customsFeeMinor: 300n, status: "failed",
      paymentProvider: order.paymentProvider, providerAccountId: order.providerAccountId, merchantAccountId: order.merchantAccountId,
    });
    const afterFailed = await renderOrder(db, afterPartialRow, "orders/updated");
    assert.equal(afterFailed.current_total_duties_set.presentment_money.amount, "3.60");
    assert.equal(afterFailed.current_total_tax, "1.18");
    assert.equal(afterFailed.current_total_additional_fees_set.presentment_money.amount, "3.00");
    checkSum(afterFailed);
  });

  test("DDP pre-shipment cancellation full refund zeroes current duties, import tax, and customs fee while preserving originals", async () => {
    const { db } = t;
    const { order, port, stripe } = await paidDdp(db, 2);
    const { orgId, id } = order;
    const [line] = await db.select().from(orderLines).where(eq(orderLines.orderId, id));
    const expectedLineDutyId = Number(derivedLegacyId(`duty:${line.id}`));

    await withLandedCostPort(port, () => sweepLandedCost(db, orgId));
    await withTx(db, (tx) => cancelOrderNow(tx, orgId, id, cancelInput({ reason: "customer", restock: true }), "staff", new Date()));
    await withLandedCostPort(port, () => sweepLandedCost(db, orgId));
    await refundOrder(db, stripe, orgId, randomUUIDv7(), { idOrNumber: id, amountMinor: Number(order.totalMinor), reason: "cancelled" }, true);
    const [cancelRefund] = await db.select().from(refunds).where(eq(refunds.orderId, id));

    const refundBody = await renderRefund(db, order, cancelRefund.id);
    assertMatchesSample("refunds/create", refundBody, REFUND_ALLOW);
    assert.equal(refundBody.total_duties_set.presentment_money.amount, "7.20");
    assert.deepEqual(refundBody.duties.map((d: Json) => [d.duty_id, d.amount_set.presentment_money.amount]), [[expectedLineDutyId, "7.20"]]);

    const [updatedOrder] = await db.select().from(orders).where(eq(orders.id, id));
    const orderBody = await renderOrder(db, updatedOrder, "orders/updated");
    assertMatchesSample("orders/updated", orderBody, ORDER_ALLOW);
    assert.equal(orderBody.original_total_duties_set.presentment_money.amount, "7.20");
    assert.equal(orderBody.current_total_duties_set.presentment_money.amount, "0.00");
    assert.equal(orderBody.original_total_additional_fees_set.presentment_money.amount, "3.00");
    assert.equal(orderBody.current_total_additional_fees_set.presentment_money.amount, "0.00");
    assert.equal(orderBody.total_tax, "2.36");
    assert.equal(orderBody.current_total_tax, "0.00");
  });
});
