import { linkFormFrom, updateLinkBody } from "../../src/lib/checkout-links.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { DiscountForm } from "../../src/app/(admin)/discounts/discount-form.tsx";
import { LinkForm } from "../../src/app/(admin)/checkout-links/link-form.tsx";
import { discountPatch, discountStateFrom } from "../../src/lib/discount-form.ts";
import type { DiscountView } from "../../src/lib/engine-types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const record: DiscountView = {
  id: "d", version: 4, method: "code", code: "COTTON", title: "Cotton", kind: "percentage",
  class: "order", percentOff: "8.00", amountOffMinor: null, currency: null,
  minSubtotalMinor: "500", minQuantity: 0, appliesTo: "all", productIds: [], collectionIds: [],
  customerIds: [], oncePerCustomer: true, startsAt: "2024-04-01T12:34:56.789Z", endsAt: null,
  usageLimit: 25, usedCount: 2, active: true, combinesWith: { product: true, order: false, shipping: false },
};

it("leaves timestamps, targets and limits out of an amount change", () => {
  const saved = discountStateFrom(record, "USD");
  expect(discountPatch(record, saved, { ...saved, value: "12.5" }, "USD", true, true, 4))
    .toEqual({ expectedVersion: 4, percentOff: 12.5 });
  expect(discountPatch(record, saved, { ...saved, limitTotal: false, combines: { ...saved.combines, order: true } }, "USD", false, true, 5))
    .toEqual({ expectedVersion: 5, usageLimit: null, active: false, combinesWith: { order: true } });
});

it("offers one save action for both new and existing discounts", () => {
  for (const mode of ["create", "edit"] as const) {
    const html = renderToStaticMarkup(createElement(DiscountForm, { mode, type: "order", currency: "USD", discount: mode === "edit" ? record : undefined }));
    expect(html.match(/data-archway-action="cm.discount.save"/g)).toHaveLength(1);
    expect(html).toContain("How customers get it");
    expect(html).toContain("What they get");
    expect(html).toContain("Limits");
  }
});

it("shows the current availability on the form and keeps Pause before Save", () => {
  const link = {
    id: "l", title: "Bundle", slug: "bundle", url: "/buy/bundle", version: 2, enabled: true,
    lines: [{ variantLegacyId: "27", quantity: 1 }], tags: [], attributes: [], usesCount: 1, maxUses: 2,
    discountCode: null, expiresAt: null, note: "  Keep this  ", createdAt: "", updatedAt: "",
  };
  expect(updateLinkBody({ ...linkFormFrom(link), title: "Updated" }, link)).toEqual({ ok: true, body: { expectedVersion: 2, title: "Updated" } });
  const html = renderToStaticMarkup(createElement(LinkForm, { mode: "edit", link, products: [{ id: "p", title: "Serving bowl", version: 1, status: "active", handle: "bowl", variants: [{ id: "v", legacyResourceId: "27", title: "Moss" }] }] }));
  expect(html).toContain("Serving bowl · Moss");
  expect(html).toContain(">More<");
  expect(html).toContain("Apply creator sample preset");
  expect(html).toContain("Remove line 1");
  expect(html).toContain('aria-label="Line 1 variant ID"');
  expect(html).toContain('value="27"');
  expect(html).toContain("/ProductVariant/");
  expect(html.indexOf(">Pause<")).toBeLessThan(html.indexOf(">Save<"));
  expect(html).toContain(">Pause<");
  expect(html).toMatch(/role="switch"[^>]*aria-checked="true"/);
  expect(html).toContain('aria-label="Attribute 1 key"');
  expect(html).toContain("Existing carts stay the same");
});

it("allows cancelling creation and warns that previews spend a use before sharing", () => {
  const html = renderToStaticMarkup(createElement(LinkForm, { mode: "create" }));
  expect(html).toContain('href="/checkout-links"');
  expect(html).toContain('role="switch"');
  expect(html).toContain("A link preview that opens it does too");
  expect(html).not.toContain("Copy link");
});

it("opens a saved product scope from one field and keeps an empty scope editable", () => {
  const product = { ...record, class: "product", appliesTo: "products", productIds: ["p1"] } satisfies DiscountView;
  const render = (discount: DiscountView) => renderToStaticMarkup(createElement(DiscountForm, { mode: "edit", type: "product", currency: "USD", discount }));
  expect(render(product)).toContain('aria-label="Edit Applies to"');
  expect(render({ ...product, productIds: [] })).not.toContain('aria-label="Edit Applies to"');
});

it("keeps a minimum quantity in items in the order summary", () => {
  const discount = { ...record, minSubtotalMinor: "0", minQuantity: 3 };
  const html = renderToStaticMarkup(createElement(DiscountForm, { mode: "edit", type: "order", currency: "USD", discount }));
  expect(html).toContain("Minimum purchase of 3 items");
  expect(html).not.toContain("Orders of $");
});
