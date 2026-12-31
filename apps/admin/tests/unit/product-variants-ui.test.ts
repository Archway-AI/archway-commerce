import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/products/p1",
  useSearchParams: () => new URLSearchParams(),
}));

import { ProductEditor } from "../../src/app/(admin)/products/product-editor.tsx";
import type { VariantDetail } from "../../src/lib/engine-types.ts";

const variants: VariantDetail[] = [
  {
    id: "v-blk-s",
    title: "Black / S",
    selectedOptions: [{ name: "Color", value: "Black" }, { name: "Size", value: "S" }],
    sku: "JK-BLK-S",
    priceMinor: "5000",
    onHand: 10,
    committed: 0,
    reserved: 0,
    available: 10,
    inventoryPolicy: "deny",
    inventoryTracked: true,
    mediaId: "m-blk",
    version: 1,
  },
  {
    id: "v-blk-m",
    title: "Black / M",
    selectedOptions: [{ name: "Color", value: "Black" }, { name: "Size", value: "M" }],
    sku: "JK-BLK-M",
    priceMinor: "5000",
    onHand: 8,
    committed: 0,
    reserved: 0,
    available: 8,
    inventoryPolicy: "deny",
    inventoryTracked: true,
    mediaId: null,
    version: 1,
  },
  {
    id: "v-crm-s",
    title: "Cream / S",
    selectedOptions: [{ name: "Color", value: "Cream" }, { name: "Size", value: "S" }],
    sku: "JK-CRM-S",
    priceMinor: "5200",
    onHand: 5,
    committed: 0,
    reserved: 0,
    available: 5,
    inventoryPolicy: "deny",
    inventoryTracked: true,
    mediaId: "m-crm",
    version: 1,
  },
];

describe("product editor 2D variant controls and variant image picker", () => {
  const out = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(ProductEditor, {
        mode: "edit",
        currency: "USD",
        categories: [],
        initialVariants: variants,
        initial: {
          id: "p1",
          title: "2D Jacket",
          handle: "2d-jacket",
          status: "active",
          version: 1,
          options: [
            { id: "o1", name: "Color", position: 0, values: [{ id: "ov1", name: "Black", position: 0 }, { id: "ov2", name: "Cream", position: 1 }] },
            { id: "o2", name: "Size", position: 1, values: [{ id: "ov3", name: "S", position: 0 }, { id: "ov4", name: "M", position: 1 }] },
          ],
          media: [
            { id: "m-blk", url: "https://cdn.example.com/blk.png", alt: "Black jacket" },
            { id: "m-crm", url: "https://cdn.example.com/crm.png", alt: "Cream jacket" },
          ],
        },
      }),
    ),
  );

  it("opens the option table before the detailed editors", () => {
    expect(out).toContain(">Option</th>");
    expect(out).toContain("Edit photos");
  });

  it("renders variant search, option filters, and group-by selector", () => {
    expect(out).toContain('data-testid="variant-controls"');
    expect(out).toContain('aria-label="Filter variants"');
    expect(out).toContain('aria-label="Filter by Color"');
    expect(out).toContain('aria-label="Filter by Size"');
    expect(out).toContain('aria-label="Group variants by"');
  });

  it("renders the variant image picker for the selected variant", () => {
    expect(out).toContain('data-testid="variant-media-picker"');
    expect(out).toContain('aria-label="Assign image Black jacket to Black / S"');
    expect(out).toContain('aria-label="Assign image Cream jacket to Black / S"');
    expect(out).toContain('aria-label="Clear variant image for Black / S"');
  });
});
