// The signed order status page (/orders/status/:orgId/:legacyId) is laid out like the thank-you page: the order's
// state, shipments and address on the left, and the thank-you page's order summary on the right (thumbnails, quantity badges, no "Default Title",
// a line's visible properties, the totals). It still refuses a customer who was erased, so nothing of theirs comes back.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { beginCheckout, deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { fulfillmentLines, fulfillments, locations, media, orderLines, orders, variants } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { orderStatusLink } from "./crypto.ts";
import { SECRET } from "./test-support.ts";

const IMAGE = "https://cdn.status.test/tee.png";
const imgSrc = (csp: string | null) => (csp ?? "").split(";").map((d) => d.trim().split(/\s+/)).find(([name]) => name === "img-src")?.slice(1) ?? [];

describe("the order status page", () => {
  let w: OrderWorld;
  let seq = 0;
  before(async () => {
    w = await orderWorld("statuspage");
    const [variant] = await w.db.select().from(variants).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, w.shop.B.id)));
    await w.db.insert(media).values({ orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: 905n, productId: variant.productId, kind: "image", url: IMAGE, alt: "A tee", position: 0 });
    await w.db.update(variants).set({ title: "Default Title" }).where(and(eq(variants.orgId, w.shop.orgId), eq(variants.id, w.shop.B.id)));
  });
  after(async () => { await w.done(); });

  async function placed(attributes: { key: string; value: string }[] = []) {
    const i = ++seq;
    const email = `status${i}@example.com`;
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 2, attributes }], [], email);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_statuspage_${i}`,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    return order;
  }
  const open = async (order: typeof orders.$inferSelect) => {
    const link = new URL(orderStatusLink("http://archway.test", SECRET, order, new Date(w.c.clock.now)));
    const res = await w.app.request(link.pathname + link.search);
    return { status: res.status, html: await res.text(), csp: res.headers.get("content-security-policy") };
  };

  test("groups delivery above the shared order summary", async () => {
    const order = await placed();
    const { status, html, csp } = await open(order);
    assert.equal(status, 200);
    assert.match(html, /<div class="layout thanks"/);
    assert.match(html, /Delivery[\s\S]*<h2>Items<\/h2>/);
    assert.match(html, /<aside class="summary" data-archway-slot="order-summary" aria-label="Order summary">/);
    assert.ok(html.includes(`<span class="thumb"><img src="${IMAGE}" alt="A tee" width="64" height="64" loading="lazy"></span>`), "thumbnail");
    assert.match(html, /Qty.*<span class="qty"><span class="sr-only">Quantity <\/span>2<\/span>/s);
    assert.match(html, /<span class="name">Tee<\/span><\/span>/, "the product's name, and no variant line for Default Title");
    assert.ok(!html.includes("Default Title"), "never the words Default Title, in the summary or a shipment");
    assert.match(html, /<dl class="totals">[\s\S]*Subtotal[\s\S]*Shipping[\s\S]*Taxes[\s\S]*Total/);
    assert.ok(imgSrc(csp).includes("https://cdn.status.test"), `the policy allows the thumbnail's host: ${csp}`);
    assert.match(html, /data-testid="payment-status">Paid</);
    assert.match(html, /data-testid="fulfillment-status">Not shipped yet</);
    assert.doesNotMatch(html, / style="/, "no inline style");
  });

  test("shows a line's visible properties and never an underscore one", async () => {
    const order = await placed([{ key: "Character", value: "Conrad" }, { key: "_storyId", value: "hidden-id-123" }, { key: "Wrapped for", value: "Ada" }]);
    const { html } = await open(order);
    assert.ok(html.includes('<span class="prop">Character: Conrad</span><span class="prop">Wrapped for: Ada</span>'), "visible properties under the name");
    assert.ok(!html.includes("_storyId") && !html.includes("hidden-id-123"));
  });

  test("a shipment is a card with its items and its tracking link", async () => {
    const order = await placed();
    const [line] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    const [location] = await w.db.select().from(locations).where(eq(locations.orgId, w.shop.orgId));
    const id = randomUUIDv7();
    await w.db.insert(fulfillments).values({ orgId: w.shop.orgId, id, orderId: order.id, locationId: location.id, status: "success", trackingCompany: "UPS", trackingNumber: "1Z999", trackingUrl: "https://track.test/1Z999" });
    await w.db.insert(fulfillmentLines).values({ orgId: w.shop.orgId, fulfillmentId: id, orderId: order.id, orderLineId: line.id, quantity: 2 });
    const { html } = await open(order);
    const card = /<section class="box shipments"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    assert.match(card, /<ul class="shipment-list" data-testid="shipments">/);
    assert.match(card, /<li class="shipment"><p class="shipment-state"><strong>Shipped<\/strong><\/p><p class="shipment-items">2 × Tee<\/p><p class="tracking">UPS <a href="https:\/\/track.test\/1Z999" rel="noopener noreferrer">1Z999<\/a><\/p><\/li>/);
  });

  test("a carrier that gave a tracking link but no number: the carrier's name is the link", async () => {
    const order = await placed();
    const [location] = await w.db.select().from(locations).where(eq(locations.orgId, w.shop.orgId));
    await w.db.insert(fulfillments).values({ orgId: w.shop.orgId, id: randomUUIDv7(), orderId: order.id, locationId: location.id, status: "success", trackingCompany: "UPS", trackingNumber: null, trackingUrl: "https://track.test/package" });
    const { html } = await open(order);
    assert.ok(html.includes('<p class="tracking"><a href="https://track.test/package" rel="noopener noreferrer">UPS</a></p>'), "the link stays when only the carrier is known");
  });

  test("refuses an erased customer's order, and shows nothing they typed", async () => {
    const order = await placed([{ key: "Character", value: "Erasable Name" }]);
    assert.equal((await open(order)).status, 200);
    await w.ok("POST", `/customers/${order.customerId}/privacy/redact`, { by: "owner", force: true });
    const erased = await open(order);
    assert.equal(erased.status, 404);
    assert.ok(!erased.html.includes("Erasable Name"));
  });
});
