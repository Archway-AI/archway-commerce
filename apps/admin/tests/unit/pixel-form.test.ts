import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PixelForm } from "../../src/app/(admin)/settings/customer-events/pixels/[id]/pixel-form.tsx";
import type { CustomPixel } from "../../src/lib/settings-types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const pixel: CustomPixel = {
  id: "1", name: "Ad conversions", kind: "custom", status: "connected",
  code: "", gtm: null, allowedDomains: [], cookieNames: [], version: 1,
  createdAt: "", updatedAt: "",
  privacy: { permission: "required", analytics: true, marketing: true, preferences: false, saleOfData: false },
};

it("lets the owner choose an example event for a saved pixel and keeps its type fixed", () => {
  const out = renderToStaticMarkup(createElement(PixelForm, { pixel, hasGtm: false }));
  expect(out).toContain('aria-label="Test pixel"');
  expect(out).toContain("Example event");
  expect(out).toContain("checkout_completed");
  expect(out).toMatch(/<button(?=[^>]*id="pixel-type")(?=[^>]*disabled)[^>]*>/);
  expect(out).not.toContain("Sent to");
});

it("does not offer a simulation until a pixel is saved", () => {
  const out = renderToStaticMarkup(createElement(PixelForm, { pixel: null, hasGtm: false }));
  expect(out).not.toContain("Test pixel");
  expect(out).toContain("Google Tag Manager");
});
