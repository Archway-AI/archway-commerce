import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LevelsTable } from "../../src/app/(admin)/inventory/levels/levels-table.tsx";
import type { InventoryItem } from "../../src/lib/inv/types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const item: InventoryItem = {
  inventoryItemId: "inv-1",
  productId: "prod-1",
  productTitle: "Ceramic Mug",
  variantTitle: "12 oz",
  sku: "MUG-12",
  imageUrl: null,
  tracked: true,
  totals: { available: 10, onHand: 19, committed: 2, reserved: 4, incoming: 4, unavailable: { total: 3, damaged: 1, qualityControl: 1, safetyStock: 1, other: 0 } },
  levels: [
    {
      locationId: "loc-1",
      locationName: "Main Warehouse",
      available: 10,
      onHand: 19,
      committed: 2,
      reserved: 4,
      incoming: 4,
      lowStockThreshold: 5,
      version: 1,
      unavailable: { total: 3, damaged: 1, qualityControl: 1, safetyStock: 1, other: 0 },
    },
  ],
};

describe("inventory levels table UX controls", () => {
  it("renders selection checkboxes and inline adjust/breakdown popover triggers for a chosen location", () => {
    const html = renderToStaticMarkup(
      createElement(LevelsTable, { items: [item], locationId: "loc-1", locationName: "Main Warehouse", emptyText: "Empty" }),
    );
    const values = [...html.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map(cell => cell[1]!.replace(/<[^>]*>/g, "").trim());
    expect(values.slice(4, 6)).toEqual(["2", "4"]);
    expect(html).toContain('aria-label="Select all inventory items on page"');
    expect(html).toContain('aria-label="Select Ceramic Mug, 12 oz"');
    expect(html).toContain('aria-label="Set aside breakdown, Ceramic Mug, 12 oz"');
    expect(html).toContain('aria-label="For orders details, Ceramic Mug, 12 oz"');
    expect(html).toContain('aria-label="Ready to sell, Ceramic Mug, 12 oz"');
    expect(html).toContain('aria-label="Adjust or set Ready to sell, Ceramic Mug, 12 oz"');
    expect(html).toContain('aria-label="Adjust or set In stock, Ceramic Mug, 12 oz"');
  });

  it("keeps all-locations totals read-only while still allowing row selection", () => {
    const html = renderToStaticMarkup(
      createElement(LevelsTable, { items: [item], locationId: null, locationName: null, emptyText: "Empty" }),
    );
    expect(html).toContain('aria-label="Select Ceramic Mug, 12 oz"');
    expect(html).not.toContain('aria-label="Adjust or set Ready to sell, Ceramic Mug, 12 oz"');
  });
});

it("names the location and product when summarizing one product", () => {
  const html = renderToStaticMarkup(
    createElement(LevelsTable, { items: [item], locationId: "loc-1", locationName: "Main Warehouse", emptyText: "Empty" }),
  );
  expect(html).toContain("Ceramic Mug at Main Warehouse");
});

it("keeps mixed-product totals available through the summary view", () => {
  const props = {
    items: [item, { ...item, productId: "prod-2", inventoryItemId: "inv-2", productTitle: "Plate" }],
    locationId: "loc-1", locationName: "Main Warehouse", emptyText: "Empty",
  };
  expect(renderToStaticMarkup(createElement(LevelsTable, props))).not.toContain("Stock on this page");
  expect(renderToStaticMarkup(createElement(LevelsTable, { ...props, summary: true }))).toContain("Stock on this page");
});
