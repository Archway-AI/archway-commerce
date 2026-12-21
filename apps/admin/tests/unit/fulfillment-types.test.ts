import { describe, expect, it } from "vitest";
import { DELIVERY_LABEL, HOLD_REASON_LABEL, SHIPMENT_LABEL, STATUS_LABEL } from "../../src/lib/fulfillment-types.ts";

// The words merchants read. Every value the engine can send needs one, and none may be a raw code.
describe("fulfillment labels", () => {
  it("names every fulfillment order status", () => {
    expect(Object.keys(STATUS_LABEL).sort()).toEqual(["cancelled", "closed", "in_progress", "incomplete", "on_hold", "open", "scheduled"]);
  });
  it("names every hold reason Shopify defines", () => {
    expect(Object.keys(HOLD_REASON_LABEL).sort()).toEqual([
      "awaiting_payment", "awaiting_return_items", "high_risk_of_fraud", "incorrect_address", "inventory_out_of_stock", "online_store_post_purchase_cross_sell", "other", "unknown_delivery_date",
    ]);
  });
  it("names every shipment status", () => {
    expect(Object.keys(SHIPMENT_LABEL).sort()).toEqual([
      "attempted_delivery", "carrier_picked_up", "confirmed", "delayed", "delivered", "failure", "in_transit", "label_printed", "label_purchased", "out_for_delivery", "ready_for_pickup",
    ]);
  });
  it("shows plain words, not codes", () => {
    for (const label of [...Object.values(STATUS_LABEL), ...Object.values(HOLD_REASON_LABEL), ...Object.values(SHIPMENT_LABEL), ...Object.values(DELIVERY_LABEL)]) {
      expect(label).not.toMatch(/[_]|^[A-Z_]+$/);
    }
  });
});
