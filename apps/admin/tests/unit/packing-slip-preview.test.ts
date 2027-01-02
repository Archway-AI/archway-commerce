import { describe, expect, it } from "vitest";
import { selectPreviewOrderNumber } from "../../src/app/(admin)/settings/packing-slips/preview-order.ts";

describe("selectPreviewOrderNumber", () => {
  it("skips cancelled, closed, fulfilled, and refunded orders to pick an open packable order", () => {
    expect(
      selectPreviewOrderNumber([
        { number: 1089, status: "cancelled", fulfillmentStatus: "unfulfilled", financialStatus: "refunded" },
        { number: 1088, status: "open", fulfillmentStatus: "fulfilled", financialStatus: "paid" },
        { number: 1087, status: "closed", fulfillmentStatus: "unfulfilled", financialStatus: "paid" },
        { number: 1086, status: "open", fulfillmentStatus: "unfulfilled", financialStatus: "refunded" },
        { number: 1001, status: "open", fulfillmentStatus: "unfulfilled", financialStatus: "paid" },
      ]),
    ).toBe(1001);
  });

  it("accepts partially fulfilled open orders", () => {
    expect(
      selectPreviewOrderNumber([
        { number: 1020, status: "open", fulfillmentStatus: "fulfilled", financialStatus: "paid" },
        { number: 1019, status: "open", fulfillmentStatus: "partial", financialStatus: "paid" },
      ]),
    ).toBe(1019);
  });

  it("falls back to non-fulfilled or most recent order when no active paid packable order exists", () => {
    expect(
      selectPreviewOrderNumber([
        { number: 1010, status: "open", fulfillmentStatus: "fulfilled", financialStatus: "paid" },
        { number: 1009, status: "open", fulfillmentStatus: "unfulfilled", financialStatus: "refunded" },
      ]),
    ).toBe(1009);
    expect(
      selectPreviewOrderNumber([
        { number: 1010, status: "open", fulfillmentStatus: "fulfilled", financialStatus: "paid" },
      ]),
    ).toBe(1010);
    expect(selectPreviewOrderNumber([])).toBeNull();
  });
});
