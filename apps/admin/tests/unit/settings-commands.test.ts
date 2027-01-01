import { expect, it } from "vitest";
import { buildSettingsMenuItems } from "../../src/lib/settings-scope.ts";
import { settingsCommands } from "../../src/lib/settings-commands.ts";
import { mergeCommandEntries } from "../../src/lib/command-search.ts";

it("finds renamed settings, keeping owner commands private", () => {
  for (const [query, label] of [
    ["metafields", "Custom fields"], ["storefront filters", "Search"],
    ["users and permissions", "People and access"], ["customer events", "Events and pixels"],
    ["shipping and delivery", "Shipping and locations"], ["apps and sales channels", "Apps and services"],
  ] as const) {
    expect(mergeCommandEntries(settingsCommands("owner"), [], query).map(r => r.label)).toContain(label);
  }
  expect(settingsCommands("staff").some(c => c.href === "/keys")).toBe(false);
  expect(settingsCommands("agent")).toHaveLength(0);
});

it("uses the same page names in the menu and commands while preserving registry restrictions", () => {
  const pages = [
    { id: "customer-events", title: "Customer events", href: "/settings/customer-events", hint: "", ownerOnly: false },
    { id: "custom-data", title: "Metafields and metaobjects", href: "/settings/custom-data", hint: "", ownerOnly: false },
    { id: "keys", title: "Agent keys", href: "/keys", hint: "", ownerOnly: true },
  ];
  const menu = buildSettingsMenuItems([{ group: "parity", title: "Store", pages }], "staff", {});
  expect(menu.map(item => item.label)).toEqual(["Events and pixels", "Custom fields"]);
  for (const { label, href } of menu) {
    expect(settingsCommands("staff")).toContainEqual(expect.objectContaining({ label, href }));
  }
});

it("keeps a renamed page reachable with a full result list", () => {
  const records = Array.from({ length: 25 }, (_, i) => ({ id: String(i), label: "Record " + i, href: "/products/" + i, group: "Products" }));
  const matches = mergeCommandEntries(settingsCommands("owner"), records, "metafields");
  expect(matches[0]?.href).toBe("/settings/custom-data");
  expect(matches).toHaveLength(20);
});
