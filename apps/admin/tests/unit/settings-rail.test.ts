import { describe, expect, test } from "vitest";
import {
  filterSettingsMenuItems,
  resolveActiveSettingsItem,
  type SettingsMenuItem,
} from "../../src/lib/settings-rail.ts";

const ITEMS: SettingsMenuItem[] = [
  { id: "organization", scope: "organization", label: "Organization", href: "/settings/organization" },
  { id: "general", scope: "store", label: "General", href: "/settings/general" },
  { id: "shipping", scope: "store", label: "Shipping and delivery", href: "/settings/shipping" },
  { id: "locations", scope: "store", label: "Locations", href: "/settings/locations" },
  { id: "notifications", scope: "store", label: "Notifications", href: "/settings/notifications" },
  { id: "policies", scope: "store", label: "Policies", href: "/settings/policies" },
  { id: "return-policy", scope: "store", label: "Return rules", href: "/settings/return-policy" },
  { id: "api-access", scope: "platform", label: "API and MCP access", href: "/settings/archway/api-access" },
  { id: "data", scope: "platform", label: "Data", href: "/settings/archway/data" },
];

describe("settings rail helpers (item 31)", () => {
  test("preserves selected section across group and child routes", () => {
    expect(resolveActiveSettingsItem(ITEMS, "/settings", null)).toBe("general");
    expect(resolveActiveSettingsItem(ITEMS, "/settings", "brand")).toBe("general");
    expect(resolveActiveSettingsItem(ITEMS, "/settings/notifications/webhooks", null)).toBe("notifications");
    expect(resolveActiveSettingsItem(ITEMS, "/settings/shipping/profiles/general", null)).toBe("shipping");
    expect(resolveActiveSettingsItem(ITEMS, "/settings/local-delivery", null)).toBe("shipping");
    expect(resolveActiveSettingsItem(ITEMS, "/settings/packing-slips", null)).toBe("shipping");
    expect(resolveActiveSettingsItem(ITEMS, "/settings/policies/refund", null)).toBe("policies");
    expect(resolveActiveSettingsItem(ITEMS, "/settings/return-policy", null)).toBe("return-policy");
    expect(resolveActiveSettingsItem(ITEMS, "/keys", null)).toBe("api-access");
    expect(resolveActiveSettingsItem(ITEMS, "/settings/migrate-from-shopify", null)).toBe("data");
  });

  test("filters menu items by label and child keywords and returns empty array for misses", () => {
    expect(filterSettingsMenuItems(ITEMS, "webhooks").map((i) => i.id)).toEqual(["notifications"]);
    expect(filterSettingsMenuItems(ITEMS, "local delivery").map((i) => i.id)).toEqual(["shipping"]);
    expect(filterSettingsMenuItems(ITEMS, "packing slips").map((i) => i.id)).toEqual(["shipping"]);
    expect(filterSettingsMenuItems(ITEMS, "brand").map((i) => i.id)).toEqual(["general"]);
    expect(filterSettingsMenuItems(ITEMS, "zzz-nonexistent")).toEqual([]);
  });
});
