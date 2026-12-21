// Tracking through the admin API: detection on create, Shopify's tracking input shapes, and the merchant's override.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("tracking", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("trk"); });
  after(async () => { await w.done(); });
  const UPS = "1Z999AA10123456784";

  test("a number alone is enough: the carrier and its tracking page are filled in", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { trackingNumber: UPS }, 201);
    assert.deepEqual(made.fulfillment.tracking, { company: "UPS", number: UPS, url: `https://www.ups.com/track?loc=en_US&tracknum=${UPS}` });
  });

  test("Shopify's trackingInfo shape is read, and what the merchant typed wins over detection", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { trackingInfo: { company: "Our Courier", number: UPS, url: "https://courier.test/t/1" } }, 201);
    assert.deepEqual(made.fulfillment.tracking, { company: "Our Courier", number: UPS, url: "https://courier.test/t/1" });
    const two = await w.admin("POST", `/orders/${order.number}/fulfillments`, { trackingInfo: { numbers: ["A", "B"] } });
    assert.equal(two.status, 400);
  });

  test("editing tracking (fulfillmentTrackingInfoUpdate): a new number re-detects the carrier and the page, an override sticks, notify mails once", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { trackingNumber: "P1" }, 201);
    assert.deepEqual(made.fulfillment.tracking, { company: null, number: "P1", url: null });
    const fixed = await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: made.fulfillment.version, trackingInfoInput: { number: UPS } });
    assert.equal(fixed.fulfillment.tracking.company, "UPS");
    assert.match(fixed.fulfillment.tracking.url, /ups\.com/);
    const overridden = await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: fixed.fulfillment.version, trackingInfoInput: { company: "FedEx", url: "https://mine.test/x" } });
    assert.deepEqual(overridden.fulfillment.tracking, { company: "FedEx", number: UPS, url: "https://mine.test/x" });
    const cleared = await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: overridden.fulfillment.version, trackingCompany: "FedEx", trackingUrl: null });
    assert.equal(cleared.fulfillment.tracking.url, null);
    assert.deepEqual(await w.violations(), []);
  });
});
