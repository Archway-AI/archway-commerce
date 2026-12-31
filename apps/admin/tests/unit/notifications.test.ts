import { createElement } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { NotificationView } from "../../src/lib/engine-types.ts";
import { breadcrumbsForPath, commandsForRole } from "../../src/lib/nav.ts";
import {
  filterNotifications,
  formatRelativeDate,
  groupNotifications,
  hasUnsavedChanges,
  liquidTagForVariable,
} from "../../src/lib/notifications.ts";

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings/notifications/staff",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const { STAFF_RECIPIENT_ALERTS, StaffNotifications } = await import(
  "../../src/app/(admin)/settings/notifications/staff/staff-notifications.tsx"
);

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

  it("exposes all four recipient-delivered staff alerts and the store contact dispute alert in StaffNotifications", () => {
    const topicsSource = readFileSync(join(import.meta.dirname, "../../../../src/email/topics.ts"), "utf8");
    const catalogueSource = readFileSync(join(import.meta.dirname, "../../../../src/notifications/catalogue.ts"), "utf8");
    expect(STAFF_RECIPIENT_ALERTS.map((a) => a.handle)).toEqual([
      "staff_new_order",
      "staff_new_return_request",
      "staff_low_stock",
      "staff_new_draft_order",
    ]);
    for (const alert of STAFF_RECIPIENT_ALERTS) {
      expect(topicsSource).toContain(`"${alert.topic}"`);
      expect(catalogueSource).toContain(`"${alert.handle}"`);
    }

    const markup = renderToStaticMarkup(createElement(StaffNotifications, { recipients: ["ops@example.com"], digest: "d1" }));
    expect(markup).not.toContain("<h1");
    for (const alert of STAFF_RECIPIENT_ALERTS) {
      expect(markup).toContain(alert.label);
      expect(markup).toContain(`href="/settings/notifications/${alert.handle}"`);
    }
    expect(markup).toContain('href="/settings/notifications/staff_order_dispute_update"');
    expect(markup).toContain("ops@example.com");
  });
});
