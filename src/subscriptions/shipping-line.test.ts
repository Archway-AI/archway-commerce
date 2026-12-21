// A subscription charges its quoted shipping as a one-time line on the first invoice (Stripe takes shipping_options in payment mode only, L4 F1).
// The order names the rate it charged, the line carries Stripe's shipping tax code when Stripe Tax is on, and a discount code discounts the
// merchandise only, as in payment mode. Real routes, Postgres and the fake Stripe.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orders, sellingPlans, shippingRates, shippingZones, shops } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, deliver, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import type { World } from "./test-support.ts";

describe("a subscription's shipping line", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subship");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const zoneId = randomUUIDv7();
    await w.t.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.t.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Courier", kind: "flat", amountMinor: 500n });
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  /** A cart of two B on the weekly plan (2 x 9.00) and one A once (20.00), with these discount codes. */
  const cart = async (email: string, discountCodes: string[] = []) => {
    const made = await writeCart(w.shop.ctx, { kind: "create", input: {
      lines: [{ merchandiseId: w.shop.B.gid, quantity: 2, sellingPlanId: weekly }, { merchandiseId: w.shop.A.gid, quantity: 1 }], discountCodes, buyerIdentity: { email },
    } });
    if (!made.cart) throw new Error(JSON.stringify(made.userErrors));
    return { token: made.cart.credentials.token, key: made.cart.credentials.key, id: made.cart.cart.id };
  };
  const shippingLines = (p: Awaited<ReturnType<typeof startCheckout>>["session"]["params"]) => (p.line_items ?? []).filter((i) => !i.price_data?.product_data?.metadata);
  const invariantsHold = async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  test("the order names the rate the line charged, not a generic title", async () => {
    const started = await startCheckout(w, await cart("title@example.com"));
    assert.deepEqual(shippingLines(started.session.params).map((i) => [i.price_data!.product_data!.name, i.price_data!.unit_amount]), [["Courier", 500]]);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "title@example.com", subscription: "sub_title", invoice: "in_title" }))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, started.checkout.id)));
    assert.deepEqual([order.shippingMinor, order.totalMinor], [500n, 4300n]);
    assert.equal((order.shippingMethod as { title: string }).title, "Courier");
    await invariantsHold();
  });

  test("without Stripe Tax the line has no tax code and no tax behaviour", async () => {
    const started = await startCheckout(w, await cart("notax@example.com"));
    assert.deepEqual(shippingLines(started.session.params).map((i) => [i.price_data!.tax_behavior, i.price_data!.product_data!.tax_code]), [[undefined, undefined]]);
  });

  test("with Stripe Tax the line is tax-exclusive and carries Stripe's shipping tax code", async () => {
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    try {
      const started = await startCheckout(w, await cart("tax@example.com"));
      const p = started.session.params;
      assert.deepEqual(p.automatic_tax, { enabled: true });
      assert.deepEqual(shippingLines(p).map((i) => [i.price_data!.unit_amount, i.price_data!.tax_behavior, i.price_data!.product_data!.tax_code]), [[500, "exclusive", "txcd_92010001"]]);
      // Merchandise lines keep the shop's default product tax code.
      assert.ok((p.line_items ?? []).filter((i) => i.price_data?.product_data?.metadata).every((i) => i.price_data!.product_data!.tax_code === undefined));
    } finally {
      await w.t.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
    }
  });

  test("a discount code discounts the merchandise only: the coupon is the merchandise discount and the shipping line keeps its full price", async () => {
    const started = await startCheckout(w, await cart("save@example.com", ["SAVE10"]));
    const p = started.session.params;
    const discount = started.checkout.discountMinor;
    assert.ok(discount > 0n, "SAVE10 applies to this cart");
    assert.deepEqual(shippingLines(p).map((i) => i.price_data!.unit_amount), [500]);
    assert.equal(w.stripe.coupons.at(-1)?.amount_off, Number(discount));
    const merchandise = (p.line_items ?? []).filter((i) => i.price_data?.product_data?.metadata).reduce((sum, i) => sum + i.price_data!.unit_amount! * i.quantity!, 0);
    assert.equal(merchandise, 3800);
    assert.ok(Number(discount) <= merchandise, "the coupon never exceeds the merchandise it discounts");
    assert.equal(merchandise + 500 - Number(discount), Number(started.checkout.totalMinor));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "save@example.com", subscription: "sub_save", invoice: "in_save" }))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, started.checkout.id)));
    assert.deepEqual([order.subtotalMinor, order.discountMinor, order.shippingMinor, order.totalMinor], [3800n, discount, 500n, 4300n - discount]);
    await invariantsHold();
  });
});
