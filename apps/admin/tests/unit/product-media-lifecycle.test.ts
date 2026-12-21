import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import { SaveBar } from "../../src/components/save-bar.tsx";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/products/p1",
  useSearchParams: () => new URLSearchParams(),
}));

import { ProductEditor } from "../../src/app/(admin)/products/product-editor.tsx";
import type { VariantDetail } from "../../src/lib/engine-types.ts";

const variant = {
  id: "v1",
  title: "Default Title",
  sku: "T-1",
  priceMinor: "2500",
  onHand: 10,
  committed: 0,
  reserved: 0,
  available: 10,
  inventoryPolicy: "deny",
  selectedOptions: [],
  version: 1,
} as unknown as VariantDetail;

describe("product media save lifecycle labels and featured badge", () => {
  it("labels edit-mode media as saving immediately and marks the first image as Featured", () => {
    const out = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ProductEditor, {
          mode: "edit",
          currency: "USD",
          categories: [],
          initialVariants: [variant],
          initial: {
            id: "p1",
            title: "Beanie",
            handle: "beanie",
            status: "active",
            version: 1,
            media: [
              { id: "m1", url: "https://cdn.example.com/1.png", alt: "Front" },
              { id: "m2", url: "https://cdn.example.com/2.png", alt: "Back" },
            ],
          },
        }),
      ),
    );
    expect(out).toContain("Media changes save immediately");
    expect(out).toContain("data-testid=\"featured-media-badge\"");
    expect(out).toContain("Featured");
  });

  it("labels create-mode media as saving when the product is created", () => {
    const out = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ProductEditor, {
          mode: "create",
          currency: "USD",
          categories: [],
        }),
      ),
    );
    expect(out).toContain("Media saves when you create this product");
  });

  it("renders SaveBar with an explicit scope note while keeping Unsaved changes region", () => {
    const out = renderToStaticMarkup(
      createElement(SaveBar, {
        dirty: true,
        onSave: () => {},
        onDiscard: () => {},
        action: "cm.product.update",
        note: "Applies to product details, variants, and collections. Media saves immediately.",
      }),
    );
    expect(out).toContain('aria-label="Unsaved changes"');
    expect(out).toContain("Unsaved changes");
    expect(out).toContain("Media saves immediately.");
  });
});
