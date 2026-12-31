import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import type { VariantDetail } from "../../src/lib/engine-types.ts";
import {
  setLocationAvailable,
  setLocationOnHand,
  variantDetailToGridRow,
  variantGridRowToPayload,
} from "../../src/lib/variant-grid.ts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/products/p1",
  useSearchParams: () => new URLSearchParams(),
}));

import { ProductEditor } from "../../src/app/(admin)/products/product-editor.tsx";

const multiLocVariant: VariantDetail = {
  id: "v-multi",
  title: "Default Title",
  sku: "SB-MULTI",
  priceMinor: "12000",
  onHand: 29,
  committed: 2,
  reserved: 0,
  available: 23,
  inventoryTracked: true,
  inventoryPolicy: "deny",
  selectedOptions: [{ name: "Title", value: "Default Title" }],
  inventoryLevels: [
    { locationId: "loc-1", locationName: "Main Warehouse", isDefault: true, onHand: 11, available: 8, committed: 2, reserved: 0, unavailable: 1 },
    { locationId: "loc-2", locationName: "West Hub", isDefault: false, onHand: 18, available: 15, committed: 0, reserved: 0, unavailable: 3 },
  ],
  version: 1,
};

describe("location-scoped inventory in Product Editor", () => {
  it("edits one location without touching the other and sends only changed locationStocks", () => {
    const row = variantDetailToGridRow(multiLocVariant, "USD");
    expect(row.locationLevels).toHaveLength(2);

    // Unchanged row sends empty locationStocks and omits aggregate onHand so no location is clobbered
    const unchangedPayload = variantGridRowToPayload(row, "USD", false);
    expect(unchangedPayload.onHand).toBeUndefined();
    expect(unchangedPayload.locationStocks).toEqual([]);

    // Editing loc-1 available from 8 -> 12 shifts loc-1 onHand from 11 -> 15 and leaves loc-2 completely unchanged
    const editedAvail = setLocationAvailable(row, "loc-1", "12");
    expect(editedAvail.locationLevels?.[0]?.onHand).toBe("15");
    expect(editedAvail.locationLevels?.[0]?.available).toBe(12);
    expect(editedAvail.locationLevels?.[1]?.onHand).toBe("18");
    expect(editedAvail.locationLevels?.[1]?.available).toBe(15);

    const payload = variantGridRowToPayload(editedAvail, "USD", false);
    expect(payload.onHand).toBeUndefined();
    expect(payload.locationStocks).toEqual([{ locationId: "loc-1", onHand: 15 }]);

    // Editing loc-2 onHand from 18 -> 20 shifts loc-2 available from 15 -> 17 and leaves loc-1 untouched
    const editedOnHand = setLocationOnHand(row, "loc-2", "20");
    expect(editedOnHand.locationLevels?.[0]?.onHand).toBe("11");
    expect(editedOnHand.locationLevels?.[1]?.onHand).toBe("20");
    expect(editedOnHand.locationLevels?.[1]?.available).toBe(17);
    expect(variantGridRowToPayload(editedOnHand, "USD", false).locationStocks).toEqual([{ locationId: "loc-2", onHand: 20 }]);
  });

  it("renders per-location inventory breakdown with committed, unavailable, available, and on hand inputs", () => {
    const out = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ProductEditor, {
          mode: "edit",
          currency: "USD",
          categories: [],
          locations: [
            { id: "loc-1", name: "Main Warehouse" },
            { id: "loc-2", name: "West Hub" },
          ],
          initialVariants: [multiLocVariant],
          initial: {
            id: "p-multi",
            title: "Multi-managed Snowboard",
            handle: "multi-managed-snowboard",
            status: "active",
            version: 1,
          },
        }),
      ),
    );
    expect(out).toContain('data-testid="variant-location-inventory"');
    expect(out).toContain("Main Warehouse");
    expect(out).toContain("West Hub");
    expect(out).toContain('aria-label="Ready to sell at Main Warehouse for Default Title"');
    expect(out).toContain('aria-label="In stock at Main Warehouse for Default Title"');
    expect(out).toContain('aria-label="Ready to sell at West Hub for Default Title"');
    expect(out).toContain('aria-label="In stock at West Hub for Default Title"');
  });
});
