import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MetafieldDefinitionForm } from "../../src/app/(admin)/settings/custom-data/metafield-definition-form.tsx";
import { ownerBySlug } from "../../src/lib/custom-data.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

it("offers Orders and keeps order fields private with repeatable values", () => {
  const owner = ownerBySlug("orders");
  expect(owner?.type).toBe("ORDER");
  const html = renderToStaticMarkup(createElement(MetafieldDefinitionForm, { owner: owner!, editable: true }));
  expect(html).toContain("Order fields are private");
  expect(html).not.toContain("md-storefront");
  expect(html).not.toContain("md-unique");
});

it.each([1, null])("shows the saved product pin position %s in the editor", pinnedPosition => {
  const owner = ownerBySlug("products")!;
  const initial = {
    id: "abc", gid: "abc", version: 1, ownerType: owner.type, namespace: "custom", key: "care", name: "Care steps",
    description: null, type: "multi_line_text_field", validations: [], storefrontAccess: false, uniqueValues: false,
    pinnedPosition, metafieldsCount: 1, access: { admin: "MERCHANT_READ_WRITE", storefront: "NONE" },
    capabilities: { uniqueValues: { enabled: false } },
  };
  const html = renderToStaticMarkup(createElement(MetafieldDefinitionForm, { owner, initial, editable: true }));
  expect(html).toContain("No two products can hold the same value");
  expect(html).toContain(pinnedPosition === null ? "Not pinned" : "Pinned at position 1");
  expect(html).toMatch(/<fieldset disabled="">.*id="md-pin"/s);
  expect(html).toContain(pinnedPosition === null ? "Pinning adds this field to the end" : "Show this field first on the product page");
});
