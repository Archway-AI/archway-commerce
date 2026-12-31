import { describe, expect, it } from "vitest";
import { DELIVERY_LABEL, HOLD_REASON_LABEL, REQUEST_ACTIONS, REQUEST_STATUS_LABEL, SHIPMENT_LABEL, STATUS_LABEL, isServiceAssigned, requestActions } from "../../src/lib/fulfillment-types.ts";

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

describe("3PL request actions", () => {
  const fo = (requestStatus: string, status = "open", locationId = "loc") => ({ id: "fo1", requestStatus, status, locationId }) as never;
  const svc = ["loc"];
  it("offers nothing off a service location with no request, or without an id", () => {
    expect(requestActions(fo("unsubmitted"), [])).toEqual([]);
    expect(requestActions({ ...(fo("unsubmitted") as object), id: null } as never, svc)).toEqual([]);
    expect(requestActions({ id: "x", status: "open", locationId: "loc" } as never, [])).toEqual([]);
  });
  it("offers the right buttons per request status", () => {
    for (const s of ["unsubmitted", "rejected", "closed", "cancellation_accepted"]) expect(requestActions(fo(s), svc)).toEqual(["request"]);
    expect(requestActions(fo("unsubmitted", "closed"), svc)).toEqual([]);
    expect(requestActions(fo("submitted"), svc)).toEqual(["accept", "reject"]);
    expect(requestActions(fo("submitted", "closed"), svc)).toEqual([]);
    expect(requestActions(fo("cancellation_requested", "cancelled"), svc)).toEqual([]);
    expect(requestActions(fo("cancellation_requested", "in_progress"), svc)).toEqual(["accept_cancel", "reject_cancel"]);
    expect(requestActions(fo("accepted"), svc)).toEqual(["request_cancel", "close"]);
    expect(requestActions(fo("cancellation_requested"), svc)).toEqual(["accept_cancel", "reject_cancel"]);
    expect(requestActions(fo("cancellation_rejected"), svc)).toEqual(["close"]);
    expect(requestActions(fo("cancellation_rejected", "in_progress"), svc)).toEqual(["close"]);
    expect(requestActions(fo("cancellation_rejected", "closed"), svc)).toEqual([]);
    // The engine cancels or closes open and in-progress fulfilment orders; one already closed as incomplete offers nothing.
    expect(requestActions(fo("accepted", "in_progress"), svc)).toEqual(["request_cancel", "close"]);
    expect(requestActions(fo("accepted", "incomplete"), svc)).toEqual([]);
    expect(requestActions(fo("closed", "incomplete"), svc)).toEqual([]);
    expect(requestActions(fo("accepted", "closed"), svc)).toEqual([]);
  });
  it("treats an existing request as 3PL-assigned even when the service location is unknown", () => {
    expect(isServiceAssigned(fo("accepted"), [])).toBe(true);
    expect(isServiceAssigned(fo("unsubmitted"), [])).toBe(false);
    expect(requestActions(fo("submitted"), [])).toEqual(["accept", "reject"]);
  });
  it("names every request status and action in plain words", () => {
    expect(Object.keys(REQUEST_STATUS_LABEL)).toHaveLength(8);
    for (const a of Object.values(REQUEST_ACTIONS)) expect(a.path).toMatch(/^[a-z/-]+$/);
  });
});
