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

  it("plays a video, links an external one, downloads a model, and never puts their files in an img", () => {
    const media = [
      { id: "m1", url: "https://cdn.example.com/chair.glb", alt: "Model", kind: "model_3d" as const, previewUrl: null },
      { id: "m2", url: "https://cdn.example.com/spin.mp4", alt: "Spin", kind: "video" as const, previewUrl: "https://cdn.example.com/poster.jpg" },
      { id: "m3", url: "https://www.youtube.com/embed/dQw4w9WgXcQ", alt: "Review", kind: "external_video" as const, previewUrl: null },
      { id: "m4", url: "https://cdn.example.com/front.png", alt: "Front", kind: "image" as const },
    ];
    const out = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(ProductEditor, {
        mode: "edit", currency: "USD", categories: [], initialVariants: [{ ...variant, mediaId: "m1" }],
        initial: { id: "p1", title: "Chair", handle: "chair", status: "active", version: 1, media },
      })),
    );
    const video = /<video[^>]*>/.exec(out)?.[0] ?? "";
    for (const attr of ['controls=""', 'preload="metadata"', 'poster="https://cdn.example.com/poster.jpg"', 'src="https://cdn.example.com/spin.mp4"']) expect(video).toContain(attr);
    expect(out).toMatch(/<a href="https:\/\/www\.youtube\.com\/embed\/dQw4w9WgXcQ" target="_blank" rel="noopener noreferrer"/);
    expect(out).toMatch(/<a href="https:\/\/cdn\.example\.com\/chair\.glb" download=""/);
    expect(out).not.toContain("<iframe");
    for (const img of out.match(/<img[^>]*>/g) ?? []) expect(img).not.toMatch(/\.(?:mp4|glb)|youtube/);
    expect(out.match(/featured-media-badge/g)).toHaveLength(1);
    expect(out.indexOf("featured-media-badge")).toBeGreaterThan(out.indexOf("front.png"));
    expect(out).toContain('aria-label="Assign video Spin to Default Title"');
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
