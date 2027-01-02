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
let productExtras: Record<string, unknown> = {};

vi.mock("../../src/lib/reads.ts", () => ({
  loadProducts: vi.fn(async () => ({
    items: [{ id: "p-1", handle: "tee", title: "Tee", status: "active", version: 1, variants, ...productExtras }],
    nextCursor: null,
    error: null,
  })),
}));

vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: vi.fn(async () => []) }));

vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: vi.fn(async () => ({ ok: true, data: { collections: [] } })) }));

import { engineOrgFetch } from "../../src/lib/engine.ts";
import ProductsPage from "../../src/app/(admin)/products/page.tsx";

async function render() {
  const element = await ProductsPage({ searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
}

describe("products list inventory and category", () => {
  it("renders without placeholder metrics or an eager collection lookup", async () => {
    const html = await render();
    expect(engineOrgFetch).not.toHaveBeenCalled();
    expect(html).not.toContain("No data");
    expect(html).not.toContain("90 days");
  });

  it("counts what is available, not what is on hand", async () => {
    productExtras = {};
    variants = [variant("v1", 25, 2, 1, 22), variant("v2", 10, 10, 0, 0)];
    const html = await render();
    expect(html).toContain("22 in stock");
    expect(html).not.toContain("35 in stock");
    expect(html).toContain("for 2 variants");
  });

  it("shows an untracked product as not tracked", async () => {
    productExtras = {};
    variants = [variant("v1", null, null, null, null)];
    expect(await render()).toContain("Inventory not tracked");
  });

  it("displays imported taxonomy category name with full path tooltip and falls back to categoryId", async () => {
    variants = [];
    productExtras = {
      categoryId: "me-1-1",
      categoryName: "Children's Books",
      categoryFullName: "Media > Books > Children's Books",
    };
    const namedHtml = await render();
    expect(namedHtml).toContain("Children&#x27;s Books");
    expect(namedHtml).toContain('title="Media &gt; Books &gt; Children&#x27;s Books"');

    productExtras = { categoryId: "me-1" };
    const fallbackHtml = await render();
    expect(fallbackHtml).toContain("me-1");
  });
});
