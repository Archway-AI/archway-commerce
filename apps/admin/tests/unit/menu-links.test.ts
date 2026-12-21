import { expect, it, vi } from "vitest";
import type { MenuDraftItem } from "../../src/lib/menu.ts";
import { menuLinkError, menuLinkLabel } from "../../src/app/(admin)/content/menu-link-fields.tsx";

vi.mock("../../src/app/(admin)/content/reference-picker.tsx", () => ({ ReferencePicker: () => null }));

const link: MenuDraftItem = {
  id: "contact", title: "Contact", type: "HTTP", url: "mailto:info@example.com",
  items: [], tags: [], resourceId: null, resourceTitle: null,
};

it("keeps an existing email or telephone destination when its label changes", () => {
  for (const url of ["mailto:info@example.com", "tel:+12025550101"]) {
    const original = { ...link, url };
    expect(menuLinkError({ ...original, title: "Get in touch" }, original)).toBeNull();
    expect(menuLinkError({ ...original, url: "invalid address" }, original)).toBeTruthy();
    expect(menuLinkError({ ...original, url: "https://example.com" }, original)).toBeNull();
    expect(menuLinkError(original)).toMatch(/http/i);
  }
});

it("shows which destination needs to be repaired after a resource is deleted", () => {
  expect(menuLinkLabel({ ...link, type: "PAGE", url: null })).toBe("Broken link · Page");
});
