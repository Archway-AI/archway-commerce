import { describe, expect, it } from "vitest";
import type { FulfillmentLike } from "../../src/lib/order-fulfillments.ts";
import { fulfillmentEntries, isShipped } from "../../src/lib/order-timeline.ts";

const fulfillment = (over: Partial<FulfillmentLike> = {}): FulfillmentLike => ({
  id: "f1", status: "pending", shipmentStatus: null, tracking: { company: null, number: null, url: null }, notifyCustomer: false,
  created: "2026-12-02T10:00:00Z", cancelledAt: null, lines: [{ orderLineId: "l1", quantity: 2 }], ...over,
});

// A shipment that has gone out is told by fulfillmentTimeline (order-fulfillments.test.ts); this timeline says only what that one cannot: not yet shipped, or failed.
describe("what the order timeline says of a shipment that has not gone out", () => {
  it("has no entry for an order with none, and none for one that shipped", () => {
    expect(fulfillmentEntries(undefined)).toEqual([]);
    expect(fulfillmentEntries([])).toEqual([]);
    expect(fulfillmentEntries([fulfillment({ status: "success" }), fulfillment({ status: "cancelled", cancelledAt: "2026-12-03T09:00:00Z" })])).toEqual([]);
    expect([isShipped({ status: "success" }), isShipped({ status: "cancelled" }), isShipped({ status: "pending" }), isShipped({ status: "failure" })]).toEqual([true, true, false, false]);
  });

  it("calls a fulfilment a warehouse is still working on a request, with its tracking when given", () => {
    expect(fulfillmentEntries([fulfillment({ tracking: { company: "UPS", number: "1Z999", url: null } })])[0])
      .toEqual({ at: "2026-12-02T10:00:00Z", label: "Fulfillment requested", detail: "Tracking number 1Z999 (UPS)" });
  });

  it("says plainly that there was no tracking number, and keeps a carrier given without one", () => {
    expect(fulfillmentEntries([fulfillment()])[0]!.detail).toBe("No tracking number");
    expect(fulfillmentEntries([fulfillment({ status: "open", tracking: { company: "Canada Post", number: null, url: null } })])[0]!.detail).toBe("Carrier Canada Post, no tracking number");
  });

  it("says a shipment email was requested, not that one was sent", () => {
    const entry = fulfillmentEntries([fulfillment({ notifyCustomer: true })])[0]!;
    expect(entry.detail).toContain("Shipment email requested");
    expect(entry.detail).not.toMatch(/emailed|sent/i);
  });

  it("says a failed fulfilment failed", () => {
    expect(fulfillmentEntries([fulfillment({ status: "failure" })])[0]).toEqual({ at: "2026-12-02T10:00:00Z", label: "Fulfillment failed", detail: "The warehouse could not ship these items" });
  });
});
