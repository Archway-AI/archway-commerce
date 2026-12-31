import { describe, expect, it } from "vitest";
import type { NotificationView } from "../../src/lib/engine-types.ts";
import { breadcrumbsForPath, commandsForRole } from "../../src/lib/nav.ts";
import {
  filterNotifications,
  formatRelativeDate,
  groupNotifications,
  hasUnsavedChanges,
  liquidTagForVariable,
} from "../../src/lib/notifications.ts";

const sample = (over: Partial<NotificationView>): NotificationView => ({
  handle: "order_confirmation",
  title: "Order confirmation",
  description: "Sent automatically to the customer after they place an order.",
  category: "customer",
  group: "Orders",
  topic: "orders/create",
  canDisable: false,
  enabled: true,
  customized: false,
  subject: "Order {{ name }} confirmed",
  body: "<p>Hi</p>",
  bodyEditable: false,
  customBodyKept: false,
  defaultSubject: "Order {{ name }} confirmed",
  defaultBody: "<p>Hi</p>",
  variables: [{ name: "name", description: "Order name" }],
  version: 0,
  updatedAt: null,
  updatedBy: null,
  recentOpsNotice: null,
  ...over,
});

describe("Settings > Notifications UI helpers", () => {
  const items: NotificationView[] = [
    sample({ handle: "order_confirmation", title: "Order confirmation", category: "customer", group: "Orders", customized: true }),
    sample({ handle: "shipping_confirmation", title: "Shipping confirmation", category: "customer", group: "Shipping" }),
    sample({ handle: "staff_new_order", title: "New order", category: "staff", group: "Staff notifications", canDisable: true, enabled: false }),
  ];

  it("filters notifications by tab and search query", () => {
    expect(filterNotifications(items, "all", "")).toHaveLength(3);
    expect(filterNotifications(items, "customer", "")).toHaveLength(2);
    expect(filterNotifications(items, "staff", "")).toHaveLength(1);
    expect(filterNotifications(items, "customized", "").map((i) => i.handle)).toEqual([
      "order_confirmation",
      "staff_new_order",
    ]);
    expect(filterNotifications(items, "all", "shipping").map((i) => i.handle)).toEqual(["shipping_confirmation"]);
  });

  it("preserves section order when grouping customer and staff notifications", () => {
    const sections = groupNotifications(items);
    expect(sections.map((s) => s.title)).toEqual(["Customer notifications", "Staff notifications"]);
    expect(sections[0]?.groups.map((g) => g.group)).toEqual(["Orders", "Shipping"]);
    expect(sections[1]?.groups.map((g) => g.group)).toEqual(["Staff notifications"]);
  });

  it("detects unsaved editor changes and formats Liquid insertion tags", () => {
    const saved = sample({});
    expect(hasUnsavedChanges(saved, { subject: saved.subject, body: saved.body, enabled: true })).toBe(false);
    expect(hasUnsavedChanges(saved, { subject: "Changed", body: saved.body, enabled: true })).toBe(true);
    expect(hasUnsavedChanges(saved, { subject: saved.subject, body: "<p>New</p>", enabled: true })).toBe(true);
    expect(hasUnsavedChanges(saved, { subject: saved.subject, body: saved.body, enabled: false })).toBe(true);
    expect(liquidTagForVariable("order.name")).toBe("{{ order.name }}");
  });

  it("formats relative dates for version history and alerts", () => {
    const now = new Date("2026-12-07T15:00:00");
    expect(formatRelativeDate("2026-12-07T14:24:00", now)).toMatch(/^Today at /);
    expect(formatRelativeDate("2026-12-06T10:00:00", now)).toMatch(/^Yesterday at /);
    expect(formatRelativeDate("2026-12-03T10:00:00", now)).toBe("Dec 3");
    expect(formatRelativeDate(null, now)).toBe("—");
  });

  it("exposes Notifications in breadcrumbs and command palette for owner and staff only", () => {
    expect(breadcrumbsForPath("/settings/notifications/order_confirmation")).toEqual([
      { label: "Home", href: "/" },
      { label: "Settings", href: "/settings" },
      { label: "Notifications", href: "/settings/notifications" },
      { label: "order_confirmation" },
    ]);
    expect(commandsForRole("owner").some((c) => c.id === "cmd-notifications")).toBe(true);
    expect(commandsForRole("staff").some((c) => c.id === "cmd-notifications")).toBe(true);
    expect(commandsForRole("agent").some((c) => c.id === "cmd-notifications")).toBe(false);
  });
});

it("keeps both email destinations and webhooks in notification navigation", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { SettingsTabs } = await import("../../src/components/settings-tabs.tsx");
  const html = renderToStaticMarkup(createElement(SettingsTabs, { group: "notifications", active: "/settings/notifications" }));
  expect(html).toMatch(/Customer emails.*Staff emails.*Webhooks/);
  expect(html).toContain('href="/settings/notifications/staff"');
  expect(html).toContain('href="/settings/notifications/webhooks"');
});

it("shows a searchable index with refund immediately after confirmation and status filters", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const { NotificationsList } = await import("../../src/app/(admin)/settings/notifications/notifications-list.tsx");
  const templates = [sample({ handle: "order_cancelled", title: "Order canceled" }), sample({ handle: "order_refund", title: "Order refund" }), sample({})];
  const html = renderToStaticMarkup(createElement(NotificationsList, { notifications: templates }));
  expect(html).toContain("Search email templates");
  expect(html).toMatch(/>Filter</);
  expect(html).toMatch(/Order confirmation.*Order refund.*Order canceled/s);
});
