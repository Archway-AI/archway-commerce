// The product page's "Available" for a variant with stock committed to an order: on hand 10, committed 3, shows 7, and the on hand stays editable.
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

const variant = { id: "v1", title: "Default Title", sku: "T-1", priceMinor: "2500", compareAtMinor: null, costMinor: null, onHand: 10, committed: 3, reserved: 0, available: 7, inventoryPolicy: "deny", selectedOptions: [], version: 1 } as unknown as VariantDetail;

describe("product editor, a variant with stock committed to an order", () => {
  const out = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ProductEditor, {
    mode: "edit", currency: "USD", categories: [], initialVariants: [variant],
    initial: { id: "p1", title: "Tee", handle: "tee", status: "active", version: 1 } as never,
  })));

  it("shows Available as on hand less committed, and says why", () => {
    expect(/aria-label="Ready to sell for Default Title"[^>]*value="7"/.test(out)).toBe(true);
    expect(out).toContain("For orders 3 · Held at checkout 0 · Set aside 0");
  });

  it("keeps the on hand count as the field a person edits", () => {
    expect(/aria-label="In stock for Default Title"[^>]*value="10"/.test(out) || /value="10"[^>]*aria-label="In stock for Default Title"/.test(out)).toBe(true);
  });
});

// One variant with a sellable pool of 20, 2 damaged and 2 committed: on hand (total) 22, available 18. The editor shows the API's 18, as the list does.
describe("product editor, a variant with damaged and committed stock", () => {
  const damaged = { ...variant, onHand: 22, committed: 2, reserved: 0, available: 18 } as unknown as VariantDetail;
  const out = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ProductEditor, {
    mode: "edit", currency: "USD", categories: [], initialVariants: [damaged],
    initial: { id: "p1", title: "Tee", handle: "tee", status: "active", version: 1 } as never,
  })));

  it("shows the detail read's available number, not its own arithmetic", () => {
    expect(/aria-label="Ready to sell for Default Title"[^>]*value="18"/.test(out)).toBe(true);
    expect(/aria-label="In stock for Default Title"[^>]*value="22"/.test(out)).toBe(true);
  });
});

it("places a stock row for each location after variants and before shipping", () => {
  const out = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ProductEditor, {
    mode: "create", currency: "USD", categories: [],
    locations: [{ id: "1", name: "Shop" }, { id: "2", name: "Depot" }],
  })));
  expect(out).toMatch(/>Price<.*>Variants<.*>Inventory<.*<table.*Quantity at Shop.*<\/tr><tr.*Quantity at Depot.*<\/table>.*>Shipping</s);
});
