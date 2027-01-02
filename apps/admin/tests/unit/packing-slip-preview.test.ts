import { describe, expect, it } from "vitest";
import type { FulfillmentOrderView } from "../../src/lib/fulfillment-types.ts";
import {
  findPreviewOrderNumber,
  hasPackableFulfillmentLines,
  type PackingSlipOrderDetail,
  type PackingSlipOrderListPage,
} from "../../src/app/(admin)/settings/packing-slips/preview-order.ts";

function makeFo(overrides: Partial<FulfillmentOrderView> = {}): FulfillmentOrderView {
  return {
    id: "fo-1",
    locationId: "loc-1",
    locationName: "Warehouse",
    status: "open",
    supportedActions: [],
    deliveryMethod: "SHIPPING",
    fulfillAt: null,
    holds: [],
    lineItems: [
      {
        orderLineId: "line-1",
        title: "Cotton Tee",
        variantTitle: null,
        sku: "TEE-1",
        requiresShipping: true,
        totalQuantity: 1,
        fulfilledQuantity: 0,
        remainingQuantity: 1,
      },
    ],
    ...overrides,
  };
}

describe("hasPackableFulfillmentLines", () => {
  it("requires an open/in-progress fulfillment order with shippable remaining lines", () => {
    expect(hasPackableFulfillmentLines([makeFo()])).toBe(true);
    expect(hasPackableFulfillmentLines([makeFo({ status: "closed" })])).toBe(false);
    expect(hasPackableFulfillmentLines([makeFo({ status: "cancelled" })])).toBe(false);
    expect(
      hasPackableFulfillmentLines([
        makeFo({
          lineItems: [
            {
              orderLineId: "line-digital",
              title: "E-book",
              variantTitle: null,
              sku: null,
              requiresShipping: false,
              totalQuantity: 1,
              fulfilledQuantity: 0,
              remainingQuantity: 1,
            },
          ],
        }),
      ]),
    ).toBe(false);
    expect(
      hasPackableFulfillmentLines([
        makeFo({
          lineItems: [
            {
              orderLineId: "line-done",
              title: "Cotton Tee",
              variantTitle: null,
              sku: null,
              requiresShipping: true,
              totalQuantity: 1,
              fulfilledQuantity: 1,
              remainingQuantity: 0,
            },
          ],
        }),
      ]),
    ).toBe(false);
  });
});

describe("findPreviewOrderNumber", () => {
  it("skips digital-only orders on page 1, follows cursor pagination, and filters out imported orders", async () => {
    const requestedPaths: string[] = [];
    const pages: Record<string, PackingSlipOrderListPage> = {
      "/orders?status=open&imported=false&fulfillment_status=unfulfilled&limit=25": {
        orders: [{ number: 1090, status: "open", fulfillmentStatus: "unfulfilled", financialStatus: "paid" }],
        pageInfo: { hasNextPage: true, nextCursor: "cur_2" },
      },
      "/orders?status=open&imported=false&fulfillment_status=unfulfilled&limit=25&cursor=cur_2": {
        orders: [{ number: 1001, status: "open", fulfillmentStatus: "unfulfilled", financialStatus: "paid" }],
        pageInfo: { hasNextPage: false, nextCursor: null },
      },
    };
    const details: Record<number, PackingSlipOrderDetail> = {
      1090: { fulfillmentOrders: [makeFo({ lineItems: [{ orderLineId: "l1", title: "Gift card", variantTitle: null, sku: null, requiresShipping: false, totalQuantity: 1, fulfilledQuantity: 0, remainingQuantity: 1 }] })] },
      1001: { fulfillmentOrders: [makeFo()] },
    };

    const chosen = await findPreviewOrderNumber(
      async (path) => {
        requestedPaths.push(path);
        return pages[path] ?? { orders: [], pageInfo: { hasNextPage: false, nextCursor: null } };
      },
      async (orderNumber) => details[orderNumber] ?? { fulfillmentOrders: [] },
    );

    expect(chosen).toBe(1001);
    expect(requestedPaths).toEqual([
      "/orders?status=open&imported=false&fulfillment_status=unfulfilled&limit=25",
      "/orders?status=open&imported=false&fulfillment_status=unfulfilled&limit=25&cursor=cur_2",
    ]);
  });

  it("checks partial open orders when no unfulfilled open order is packable", async () => {
    const pages: Record<string, PackingSlipOrderListPage> = {
      "/orders?status=open&imported=false&fulfillment_status=unfulfilled&limit=25": {
        orders: [],
        pageInfo: { hasNextPage: false, nextCursor: null },
      },
      "/orders?status=open&imported=false&fulfillment_status=partial&limit=25": {
        orders: [{ number: 1044, status: "open", fulfillmentStatus: "partial", financialStatus: "paid" }],
        pageInfo: { hasNextPage: false, nextCursor: null },
      },
    };

    const chosen = await findPreviewOrderNumber(
      async (path) => pages[path] ?? null,
      async (orderNumber) => (orderNumber === 1044 ? { fulfillmentOrders: [makeFo()] } : { fulfillmentOrders: [] }),
    );
    expect(chosen).toBe(1044);
  });

  it("falls back to non-imported latest order only after packable filters are exhausted", async () => {
    const requestedPaths: string[] = [];
    const pages: Record<string, PackingSlipOrderListPage> = {
      "/orders?status=open&imported=false&fulfillment_status=unfulfilled&limit=25": { orders: [] },
      "/orders?status=open&imported=false&fulfillment_status=partial&limit=25": { orders: [] },
      "/orders?imported=false&limit=1": { orders: [{ number: 1012, status: "open", fulfillmentStatus: "fulfilled" }] },
    };

    const chosen = await findPreviewOrderNumber(
      async (path) => {
        requestedPaths.push(path);
        return pages[path] ?? null;
      },
      async () => ({ fulfillmentOrders: [] }),
    );
    expect(chosen).toBe(1012);
    expect(requestedPaths).toContain("/orders?imported=false&limit=1");
  });
});
