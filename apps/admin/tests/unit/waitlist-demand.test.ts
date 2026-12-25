import { describe, expect, it } from "vitest";
import type { WaitlistRow } from "../../src/lib/inv/types.ts";
import { rankWaitlist, waitlistTotals, waitlistVariantLabel } from "../../src/lib/inv/waitlist.ts";

const row = (over: Partial<WaitlistRow>): WaitlistRow => ({
  variantId: "v", productId: "p", productTitle: "Mug", variantTitle: "Default Title", sku: null, waitingCount: 0, notifiedCount: 0, available: 0, ...over,
});

describe("waitlist demand", () => {
  const rows = [
    row({ variantId: "a", productTitle: "Tee", variantTitle: "Small", sku: "TEE-S", waitingCount: 2 }),
    row({ variantId: "b", productTitle: "Mug", waitingCount: 9, notifiedCount: 4 }),
    row({ variantId: "c", productTitle: "Cap", waitingCount: 2, available: 3 }),
    row({ variantId: "d", productTitle: "Hat", waitingCount: 0, notifiedCount: 5 }),
  ];

  it("ranks the most waiting shoppers first and breaks ties by product", () => {
    expect(rankWaitlist(rows).map((r) => r.variantId)).toEqual(["b", "c", "a", "d"]);
  });

  it("does not reorder its input", () => {
    const before = rows.map((r) => r.variantId);
    rankWaitlist(rows);
    expect(rows.map((r) => r.variantId)).toEqual(before);
  });

  it("searches product, variant and SKU", () => {
    expect(rankWaitlist(rows, "tee-s").map((r) => r.variantId)).toEqual(["a"]);
    expect(rankWaitlist(rows, "SMALL").map((r) => r.variantId)).toEqual(["a"]);
    expect(rankWaitlist(rows, "zzz")).toEqual([]);
  });

  it("totals the shoppers still waiting and the items that are already back in stock", () => {
    expect(waitlistTotals(rows)).toEqual({ variants: 3, waiting: 13, inStockStillWaiting: 1 });
  });

  it("hides the default variant's title", () => {
    expect(waitlistVariantLabel("Default Title")).toBe("");
    expect(waitlistVariantLabel("Small")).toBe("Small");
  });
});
