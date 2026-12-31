// Each hold on a fulfilment order has its own Release action.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FulfillmentOrderView } from "../../src/lib/fulfillment-types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));

const { FulfillmentOrderCards } = await import("../../src/app/(admin)/orders/[id]/fulfillment-orders.tsx");

const held: FulfillmentOrderView = {
  id: "01950000-0000-7000-8000-0000000000f1",
  locationId: "01950000-0000-7000-8000-0000000000a1",
  locationName: "Warehouse",
  status: "on_hold",
  supportedActions: ["release_hold", "hold"],
  deliveryMethod: "SHIPPING",
  fulfillAt: null,
  holds: [
    { id: "01950000-0000-7000-8000-0000000000h1", handle: "fraud-app", reason: "high_risk_of_fraud", reasonNotes: "score 91", heldBy: "Fraud app", created: "2026-12-07T10:00:00.000Z" },
    { id: "01950000-0000-7000-8000-0000000000h2", handle: "", reason: "incorrect_address", reasonNotes: null, heldBy: "Sam", created: "2026-12-07T11:00:00.000Z" },
  ],
  lineItems: [{ orderLineId: "l1", title: "Tee", variantTitle: "Large", sku: null, requiresShipping: true, totalQuantity: 1, fulfilledQuantity: 0, remainingQuantity: 1 }],
};

describe("fulfilment holds on the order page", () => {
  it("lists every hold with its reason, notes and its own Release button", () => {
    const html = renderToString(createElement(FulfillmentOrderCards, { orderId: "o1", orderNumber: 1001, fulfillmentOrders: [held], fulfillments: [], locations: [] }));
    expect(html.match(/data-testid="fulfillment-hold"/g)).toHaveLength(2);
    expect(html).toContain("High risk of fraud");
    expect(html).toContain("score 91");
    expect(html).toContain("Incorrect address");
    expect(html.match(/Release hold/g)).toHaveLength(2);
    expect(html).toContain("2 holds");
  });

  it("a planned card (no id yet, as on a renewal billed before its fulfilment orders were stored) still offers Fulfill items", () => {
    const planned: FulfillmentOrderView = { ...held, id: null, status: "open", supportedActions: ["create_fulfillment", "hold", "move"], holds: [] };
    const html = renderToString(createElement(FulfillmentOrderCards, { orderId: "o1", orderNumber: 1001, fulfillmentOrders: [planned], fulfillments: [], locations: [] }));
    expect(html).toContain("Fulfill items");
    expect(html).not.toContain("Move items");
    expect(html).not.toContain("Print packing slip");
  });
});

it("offers one review for a warehouse cancellation before deciding", () => {
  const request: FulfillmentOrderView = { ...held, status: "in_progress", requestStatus: "cancellation_requested", holds: [] };
  const html = renderToString(createElement(FulfillmentOrderCards, { orderId: "o1", orderNumber: 1001, fulfillmentOrders: [request], fulfillments: [], locations: [] }));
  expect(html).toContain("Warehouse cancellation requested");
  expect(html).toContain("Review cancellation");
  expect(html).not.toContain("Reject cancellation");
});
