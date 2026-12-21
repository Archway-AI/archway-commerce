import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orderStatusLink } from "../customer/crypto.ts";
import { orderStatusRoutes } from "../customer/status.ts";
import { carts, checkoutBlocks, checkouts, orders, outbox, shopDomains } from "../db/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import "../events/shopify/orders.ts";
import { FakeStripe, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";

const SECRET = "local-checkout-settings-only-0123456789";
const row = { order: 1, enabled: true };
const rating = { type: "rating_banner", score: "4.6", maxStars: 5, starStyle: "stars", starColor: "#FFD144", label: "Based on customer reviews", backgroundColor: "#263241" };

test("server-rendered placements preserve control exposure through reload, order creation, compatible delivery and confirmation", async (t) => {
  const dbTest = await testDatabase("blockpages");
  t.after(() => dbTest.drop());
  const { db } = dbTest;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe, { paymentsShop: orgId, statusLinkSecret: SECRET }));
  await db.insert(shopDomains).values({ orgId, host: "icons.store.example", verified: true });
  const blocks = [
    { ...row, id: "stars", slot: "before_express_checkout", ...rating },
    { ...row, id: "info", slot: "before_pay_button", type: "callout_banner", tone: "info", title: "Shipping", body: "Packing takes two days." },
    { ...row, id: "delivery", slot: "after_order_summary", type: "trust_grid", columns: 2, items: [
      { icon: "truck", title: "Delivery", subtitle: "Tracked" }, { icon: { url: "https://icons.store.example/box.svg", alt: "Box" }, title: "Returns", subtitle: "Easy" },
    ] },
    { ...row, id: "control", slot: "before_pay_button", type: "control_holdout", experiment: { experimentId: "offer", variantKey: "holdout" } },
    { ...row, id: "split", slot: "after_order_summary", experiment: { experimentId: "reviews" }, variants: [
      { variantKey: "none", weight: 50, block: { type: "control_holdout" } },
      { variantKey: "show", weight: 50, block: rating },
    ] },
    { ...row, id: "thanks", slot: "thank_you_after_details", type: "quote_card", quote: "Arrived early.", attribution: "Verified customer" },
    { ...row, id: "status", slot: "order_status_after_details", type: "callout_banner", tone: "neutral", title: "Updates", body: "Check your email." },
  ];
  await db.insert(checkoutBlocks).values({ orgId, version: 1, blocks });
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
  const note = { key: "packing", value: "gift" };
  await db.update(carts).set({ attributes: [note, { key: "checkout_experiments", value: "from cart" }] })
    .where(and(eq(carts.orgId, orgId), eq(carts.id, cart.id)));
  const open = async () => {
    const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(res.status, 200);
    const [checkout] = await db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
    return { html: await res.text(), csp: res.headers.get("content-security-policy") ?? "", checkout };
  };
  const first = await open();
  const { html, csp, checkout } = first;
  assert.match(html, /data-checkout-block="stars"[\s\S]*id="express"/);
  assert.match(html, /data-checkout-block="info"[\s\S]*id="pay"/);
  assert.match(html, /id="summary-body"[\s\S]*data-checkout-block="delivery"/);
  assert.doesNotMatch(html, /data-checkout-block="(?:control|thanks|status)"/);
  assert.ok(!html.includes(SECRET));
  assert.ok(!html.includes(cart.key));
  assert.ok(!csp.includes("'unsafe-inline'"));
  const css = /<style>([^<]*)<\/style>/.exec(html)?.[1];
  assert.ok(css);
  assert.ok(csp.includes(`'sha256-${createHash("sha256").update(css).digest("base64")}'`));
  assert.ok(csp.includes("https://icons.store.example"));
  const expected = { offer: "holdout", reviews: html.includes('data-checkout-block="split"') ? "show" : "none" };
  assert.deepEqual(checkout.checkoutExperiments, expected);
  await db.update(shopDomains).set({ verified: false }).where(eq(shopDomains.orgId, orgId));
  const next = await open();
  assert.deepEqual(next.checkout.checkoutExperiments, expected);
  assert.ok(!next.html.includes("https://icons.store.example"));
  assert.ok(!next.csp.includes("https://icons.store.example"));
  const sessionId = next.checkout.stripeSessionId!;
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: next.checkout.id, orgId, sessionId, amountTotal: Number(next.checkout.totalMinor), paymentIntent: "pi_local_blocks",
  }));
  assert.equal((await deliver(app, orgId, event)).status, 200);
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, next.checkout.id)));
  assert.deepEqual(order.checkoutExperiments, expected, "no client event is needed to attribute the order");
  const [created] = await db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, "orders/create")));
  assert.deepEqual((created.payload as Record<string, unknown>).checkout_experiments, expected);
  const webhook = await renderPayload({ db, orgId, topic: "orders/create", shopDomain: "store.example", metafieldNamespaces: [], at: new Date() },
    { id: String(order.legacyId) }) as { note_attributes: { name: string; value: string }[] };
  assert.ok(!("checkout_experiments" in webhook));
  const packing = { name: note.key, value: note.value };
  assert.deepEqual(webhook.note_attributes, [packing, { name: "checkout_experiments", value: JSON.stringify(order.checkoutExperiments) }]);
  for (const topic of ["orders/paid", "orders/updated", "orders/cancelled", "orders/fulfilled", "orders/partially_fulfilled"] as const) {
    const other = await renderPayload({ db, orgId, topic, shopDomain: "store.example", metafieldNamespaces: [], at: new Date() },
      { id: String(order.legacyId) }) as typeof webhook;
    assert.deepEqual(other.note_attributes, [packing], topic);
  }
  const confirmation = await (await app.request(`/orders/thanks?session_id=${sessionId}`)).text();
  assert.match(confirmation, /id="details-h"[\s\S]*data-checkout-block="thanks"/);
  assert.doesNotMatch(confirmation, /data-checkout-block="(?:status|info|control)"/);
  assert.match(confirmation, /checkout_experiments/);
  const now = new Date();
  const status = orderStatusRoutes(db, { now: () => now, secret: SECRET, storefrontUrl: "http://store.test", publicUrl: "http://archway.test" } as never);
  const statusHtml = await (await status.fetch(new Request(orderStatusLink("http://status.test", SECRET, order, now)))).text();
  assert.match(statusHtml, /data-checkout-block="status"/);
  assert.doesNotMatch(statusHtml, /data-checkout-block="(?:thanks|stars|control)"/);
});
