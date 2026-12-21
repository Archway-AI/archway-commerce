// A subscription checkout's shipping is a line of its Stripe session, priced when the session starts, so the page lists
// the rates itself and a pick loads the checkout link again with `shipping_rate`. The link starts a session priced with that rate when the rate is
// one the checkout offers; any other value is ignored and the default rate stands.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkouts, inventoryLevels, sellingPlans, shippingRates, shippingZones } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { newCart } from "./test-support.ts";
import { GROUP_BODY, planCart, world } from "../subscriptions/test-support.ts";
import type { World } from "../subscriptions/test-support.ts";

describe("a subscription checkout's shipping rate", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  const courier = randomUUIDv7();
  const express = randomUUIDv7();
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subship");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const zoneId = randomUUIDv7();
    await w.t.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.t.db.insert(shippingRates).values([
      { orgId: w.shop.orgId, id: courier, zoneId, name: "Courier", kind: "flat", amountMinor: 500n },
      { orgId: w.shop.orgId, id: express, zoneId, name: "Express", kind: "flat", amountMinor: 1500n },
    ]);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  /** Opens a new weekly cart's checkout link with `rate`; the open checkout and the shipping line of its Stripe session. */
  const open = async (rate?: string) => {
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }], `sub-${randomUUIDv7()}@example.com`);
    const res = await w.app.request(`/checkout/${cart.token}?key=${cart.key}${rate === undefined ? "" : `&shipping_rate=${encodeURIComponent(rate)}`}`);
    assert.ok(res.status === 200 || res.status === 303, `checkout did not start: ${res.status}`);
    const [checkout] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
    const items = (w.stripe.sessions.get(checkout.stripeSessionId!)!.params.line_items ?? []) as { price_data?: { unit_amount?: number; product_data?: { name?: string } } }[];
    const line = items.find((i) => ["Courier", "Express"].includes(i.price_data?.product_data?.name ?? ""));
    return { checkout, line: line && `${line.price_data!.product_data!.name} ${line.price_data!.unit_amount}` };
  };

  test("by default, the shop's default rate", async () => {
    const { checkout, line } = await open();
    assert.equal(checkout.mode, "subscription");
    assert.equal(line, "Courier 500");
    assert.equal(checkout.shippingMinor, 500n);
  });

  test("a rate the checkout offers, picked on the page, prices the session", async () => {
    const { checkout, line } = await open(express);
    assert.equal(line, "Express 1500");
    assert.equal(checkout.shippingMinor, 1500n);
    assert.equal(checkout.shippingOptions?.options[0]?.id, express, "the picked rate is listed first, as the page shows it picked");
  });

  // As a shopper does it: the link first opens with the default rate, then a pick on that page opens the same link again with another rate.
  test("a pick on an open checkout starts a session priced with it, ends the first, and holds the stock once", async () => {
    const reserved = async () => (await w.t.db.select({ reserved: inventoryLevels.reserved }).from(inventoryLevels)
      .where(and(eq(inventoryLevels.orgId, w.shop.orgId), eq(inventoryLevels.variantId, w.shop.B.id)))).reduce((n, l) => n + l.reserved, 0);
    const before = await reserved();
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }], `sub-${randomUUIDv7()}@example.com`);
    const visit = async (rate?: string) => {
      const res = await w.app.request(`/checkout/${cart.token}?key=${cart.key}${rate ? `&shipping_rate=${rate}` : ""}`);
      assert.ok(res.status === 200 || res.status === 303, `checkout did not start: ${res.status}`);
      return w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
    };
    const [first] = await visit();
    assert.equal(first.shippingMinor, 500n);
    const open = await visit(express);
    assert.equal(open.length, 1, "one open checkout");
    const [second] = open;
    assert.notEqual(second.id, first.id);
    assert.equal(second.shippingMinor, 1500n);
    const items = (w.stripe.sessions.get(second.stripeSessionId!)!.params.line_items ?? []) as { price_data?: { unit_amount?: number; product_data?: { name?: string } } }[];
    assert.ok(items.some((i) => i.price_data?.product_data?.name === "Express" && i.price_data.unit_amount === 1500), "the new session is priced with Express");
    assert.equal(w.stripe.sessions.get(first.stripeSessionId!)!.status, "expired", "the Courier session can no longer be paid");
    assert.equal(await reserved(), before + 1, "the stock is held once");
  });

  test("a rate the checkout does not offer is ignored", async () => {
    const { line } = await open(randomUUIDv7());
    assert.equal(line, "Courier 500");
  });

  // The parameter is the subscription page's only: a one-time cart's link prices as it always did, whatever `shipping_rate` it carries. Its rates
  // go to Stripe's own form, default first, for the shopper to pick there. CA$10 item, SAVE10 (10%), Courier CA$5: 1,000 - 100 + 500 = 1,400.
  test("a one-time cart's link ignores shipping_rate: the default rate, its total and Stripe's options as without it", async () => {
    const priced = async (rate?: string) => {
      const cart = await newCart(w.shop, [{ variant: w.shop.B, quantity: 1 }], ["SAVE10"], `once-${randomUUIDv7()}@example.com`);
      const res = await w.app.request(`/checkout/${cart.token}?key=${cart.key}${rate ? `&shipping_rate=${rate}` : ""}`);
      assert.ok(res.status === 200 || res.status === 303, `checkout did not start: ${res.status}`);
      const [checkout] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
      const options = (w.stripe.sessions.get(checkout.stripeSessionId!)!.params.shipping_options ?? []) as { shipping_rate_data?: { fixed_amount?: { amount?: number } } }[];
      return { mode: checkout.mode, shipping: checkout.shippingMinor, total: checkout.totalMinor, options: options.map((o) => o.shipping_rate_data?.fixed_amount?.amount) };
    };
    const plain = { mode: "payment", shipping: 500n, total: 1400n, options: [500, 1500] };
    assert.deepEqual(await priced(), plain);
    assert.deepEqual(await priced(express), plain, "Express in the link changes nothing");
  });
});
