import { describe, expect, it } from "vitest";
import { availableOf, setAvailable, setOnHand, stockTotal, variantDetailToGridRow } from "../../src/lib/variant-grid.ts";

describe("available stock equals on-hand stock minus committed stock", () => {
  it("sums available across variants for the product list and leaves untracked ones out", () => {
    expect(stockTotal([{ onHand: 10, available: 7 }, { onHand: 5, available: 5 }, { onHand: null, available: null }])).toEqual({ tracked: 2, total: 12 });
    expect(stockTotal([{ onHand: null, available: null }])).toEqual({ tracked: 0, total: 0 });
    // an older engine sends only onHand: the list still reads it
    expect(stockTotal([{ onHand: 4 }])).toEqual({ tracked: 1, total: 4 });
  });

  it("hydrates a row with its committed units and shows available on hand less committed", () => {
    const row = variantDetailToGridRow({ id: "v", title: "S", priceMinor: "1000", onHand: 10, committed: 3, available: 7, version: 1 } as never, "CAD");
    expect(row.held).toBe(3);
    expect(availableOf(row)).toBe(7);
  });

  it("editing available moves on hand by the same amount and keeps committed", () => {
    const row = variantDetailToGridRow({ id: "v", title: "S", priceMinor: "1000", onHand: 10, committed: 3, available: 7, version: 1 } as never, "CAD");
    const next = setAvailable(row, "12");
    expect(next.onHand).toBe("15");
    expect(availableOf(next)).toBe(12);
    expect(setAvailable(row, "").onHand).toBe("");
  });
});

describe("a variant with stock that cannot be sold (damaged): on hand 22, committed 2, available 18", () => {
  const row = variantDetailToGridRow({ id: "v", title: "S", priceMinor: "1000", onHand: 22, committed: 2, reserved: 0, available: 18, version: 1 } as never, "CAD");

  it("shows the read's available, not on hand less committed", () => {
    expect(availableOf(row)).toBe(18);
  });

  it("moves on hand and available together, from either field", () => {
    const up = setAvailable(row, "20");
    expect([up.onHand, availableOf(up)]).toEqual(["24", 20]);
    const down = setOnHand(row, "21");
    expect([down.onHand, availableOf(down)]).toEqual(["21", 17]);
  });
});
