import { describe, expect, it } from "vitest";
import { blankVariantRow, generateVariantGrid, productCreateVariants, setQty } from "../../src/lib/variant-grid.ts";

const locations = [{ id: "loc-a", name: "Warehouse" }, { id: "loc-b", name: "Shop" }];

describe("the Add product page sends its one variant, with price and stock, on the first save", () => {
  it("a product with no options: price, compare-at, cost, SKU, barcode, weight, tracking and per-location quantity", () => {
    const row = { ...blankVariantRow(), price: "19.99", compareAt: "24.99", cost: "8", sku: "MUG-1", barcode: "0123", weight: "350", tracked: true, sellWhenOut: true, qty: { "loc-a": "12", "loc-b": "3" } };
    expect(productCreateVariants([row], "CAD", false, locations)).toEqual([{
      priceMinor: 1999, compareAtMinor: 2499, costMinor: 800, sku: "MUG-1", barcode: "0123", weightGrams: 350, inventoryTracked: true, inventoryPolicy: "continue",
      inventoryQuantities: [{ locationId: "loc-a", availableQuantity: 12 }, { locationId: "loc-b", availableQuantity: 3 }],
    }]);
  });

  it("empty boxes become nulls and zero stock, and an untracked variant sends no quantities", () => {
    const [v] = productCreateVariants([{ ...blankVariantRow(), price: "5", tracked: false, qty: { "loc-a": "9" } }], "CAD", false, locations);
    expect(v).toMatchObject({ priceMinor: 500, compareAtMinor: null, costMinor: null, sku: null, barcode: null, weightGrams: null, inventoryTracked: false, inventoryPolicy: "deny" });
    expect(v).not.toHaveProperty("inventoryQuantities");
  });

  it("variants from options carry their option values and each its own stock", () => {
    const grid = generateVariantGrid([{ id: "o", name: "Size", values: ["S", "M"] }], [{ ...blankVariantRow(), price: "20" }]);
    const rows = grid.map((r, i) => ({ ...r, qty: { "loc-a": String(i + 1) } }));
    const sent = productCreateVariants(rows, "CAD", true, locations);
    expect(sent.map((v) => [v.options, v.priceMinor, v.inventoryQuantities])).toEqual([
      [[{ name: "Size", value: "S" }], 2000, [{ locationId: "loc-a", availableQuantity: 1 }, { locationId: "loc-b", availableQuantity: 0 }]],
      [[{ name: "Size", value: "M" }], 2000, [{ locationId: "loc-a", availableQuantity: 2 }, { locationId: "loc-b", availableQuantity: 0 }]],
    ]);
  });

  it("setQty changes one location and leaves the others", () => {
    const row = setQty(setQty(blankVariantRow(), "loc-a", "7"), "loc-b", "2");
    expect(row.qty).toEqual({ "loc-a": "7", "loc-b": "2" });
  });
});

it.each([["USD", ""], ["USD", "9.999"], ["JPY", "12.5"]])("requires an explicit exact %s price for new options (%s)", (currency, price) => {
  const grid = generateVariantGrid([{ id: "o", name: "Size", values: ["S", "M"] }], [{ ...blankVariantRow(), price }]);
  expect(() => productCreateVariants(grid, currency, true, locations)).toThrow(/Price for S/);
  expect(productCreateVariants(grid.map(row => ({ ...row, price: "0" })), currency, true, locations)[0])
    .toMatchObject({ priceMinor: 0, costMinor: null, compareAtMinor: null });
});
