import { describe, expect, test } from "vitest";
import {
  resolveSubmenuExpanded,
  searchTriggerPlacement,
  storeSwitcherAction,
} from "../../src/lib/shell-state.ts";

describe("admin shell state helpers (item 19)", () => {
  test("deduplicates search trigger: sidebar when expanded non-mobile, header when collapsed, settings rail, or mobile", () => {
    expect(searchTriggerPlacement({ viewport: "desktop", rail: false, settingsRail: false })).toBe("sidebar");
    expect(searchTriggerPlacement({ viewport: "tablet", rail: false, settingsRail: false })).toBe("sidebar");
    expect(searchTriggerPlacement({ viewport: "desktop", rail: true, settingsRail: false })).toBe("header");
    expect(searchTriggerPlacement({ viewport: "desktop", rail: false, settingsRail: true })).toBe("header");
    expect(searchTriggerPlacement({ viewport: "mobile", rail: false, settingsRail: false })).toBe("header");
  });

  test("resolves submenu expansion for active branches and manual toggles", () => {
    // Active branch expands by default
    expect(
      resolveSubmenuExpanded({ itemId: "orders", hasChildren: true, isActiveBranch: true, manualState: {}, rail: false, settingsRail: false }),
    ).toBe(true);
    // Inactive branch starts collapsed but can be manually toggled open
    expect(
      resolveSubmenuExpanded({ itemId: "products", hasChildren: true, isActiveBranch: false, manualState: {}, rail: false, settingsRail: false }),
    ).toBe(false);
    expect(
      resolveSubmenuExpanded({ itemId: "products", hasChildren: true, isActiveBranch: false, manualState: { products: true }, rail: false, settingsRail: false }),
    ).toBe(true);
    // Active branch can also be manually collapsed
    expect(
      resolveSubmenuExpanded({ itemId: "orders", hasChildren: true, isActiveBranch: true, manualState: { orders: false }, rail: false, settingsRail: false }),
    ).toBe(false);
    // Never expanded in rail or settings rail
    expect(
      resolveSubmenuExpanded({ itemId: "orders", hasChildren: true, isActiveBranch: true, manualState: { orders: true }, rail: true, settingsRail: false }),
    ).toBe(false);
  });

  test("provides role-appropriate store switcher action", () => {
    expect(storeSwitcherAction("owner")).toEqual({
      label: "Organization & stores",
      href: "/settings/organization",
    });
    expect(storeSwitcherAction("staff")).toEqual({
      label: "Switch store key",
      href: "/sign-in",
    });
    expect(storeSwitcherAction("agent")).toEqual({
      label: "Switch store key",
      href: "/sign-in",
    });
  });
});
