import { expect, test } from "vitest";
import { activityRow, fieldLabel, type ProductActivityEvent } from "../../src/lib/product-activity.ts";

const base: ProductActivityEvent = {
  id: "r1", at: "2026-12-12T10:00:00.000Z", event: "executed", action: "cm.product.update",
  actor: { display: "Sam Staff", kind: "person" }, resource: { type: "product", id: "p1", title: "Board" }, fields: ["tags", "title"], note: null,
};

test("a saved product edit names the staff member, the product and the fields, never a code", () => {
  const row = activityRow(base, "USD");
  expect(row).toMatchObject({ who: "Sam Staff", actorType: "Staff", what: "Updated product", resource: "Board", changes: "Tags, Title", outcome: { label: "Saved", tone: "success" } });
  expect(JSON.stringify(row)).not.toMatch(/cm\./);
});

test("a price change shows both prices in the shop's currency, on the variant", () => {
  const row = activityRow({ ...base, action: "cm.price.set", resource: { type: "variant", id: "v1", title: "S" }, fields: ["priceMinor"], price: { fromMinor: 2500, toMinor: 2700 } }, "USD");
  expect(row.resource).toBe("Variant: S");
  expect(row.what).toBe("Changed price");
  expect(row.changes).toBe("Price $25.00 → $27.00");
});

test("an agent's failed edit says so and keeps the engine's error", () => {
  const row = activityRow({ ...base, event: "failed", actor: { display: "Ops Agent", kind: "agent" }, note: "The action conflicts with the current state of the shop." }, "USD");
  expect(row.actorType).toBe("Agent");
  expect(row.outcome).toEqual({ label: "Failed", tone: "critical" });
  expect(row.note).toMatch(/conflicts/);
});

test("an edit waiting for a person, an app actor and a field-less delete", () => {
  const row = activityRow({ ...base, event: "requested", action: "cm.product.delete", fields: [], actor: { display: "Sync App", kind: "app" }, resource: { type: "product", id: "p1", title: null } }, "USD");
  expect(row).toMatchObject({ actorType: "App", what: "Deleted product", resource: "Product", changes: "—", outcome: { label: "Waiting for approval", tone: "warning" } });
});

test("field labels read as words", () => {
  expect(fieldLabel("descriptionHtml")).toBe("Description");
  expect(fieldLabel("seoTitle")).toBe("SEO title");
  expect(fieldLabel("giftCardTemplateSuffix")).toBe("Gift card template suffix");
  expect(fieldLabel("taxCodeMinor")).toBe("Tax code");
});
