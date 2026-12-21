import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";

// The Inventory column of the products list says what can be sold: on hand minus what is committed to orders (and reserved in open checkouts),
// not what is on the shelf.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/products",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: vi.fn(async () => ({
    key: "test-key",
    principal: { id: "p1", kind: "person", role: "owner", display: "Owner", orgId: "org1", shopName: "Shop", currency: "USD" },
  })),
}));

const variant = (id: string, onHand: number | null, committed: number | null, reserved: number | null, available: number | null) => ({ id, onHand, committed, reserved, available });
let variants: ReturnType<typeof variant>[] = [];

vi.mock("../../src/lib/reads.ts", () => ({
  loadProducts: vi.fn(async () => ({
    items: [{ id: "p-1", handle: "tee", title: "Tee", status: "active", version: 1, variants }],
    nextCursor: null,
    error: null,
  })),
}));

vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: vi.fn(async () => []) }));

import ProductsPage from "../../src/app/(admin)/products/page.tsx";

async function render() {
  const element = await ProductsPage({ searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
}

describe("products list inventory", () => {
  it("counts what is available, not what is on hand", async () => {
    variants = [variant("v1", 25, 2, 1, 22), variant("v2", 10, 10, 0, 0)];
    const html = await render();
    expect(html).toContain("22 in stock");
    expect(html).not.toContain("35 in stock");
    expect(html).toContain("for 2 variants");
  });

  it("shows an untracked product as not tracked", async () => {
    variants = [variant("v1", null, null, null, null)];
    expect(await render()).toContain("Inventory not tracked");
  });
});
