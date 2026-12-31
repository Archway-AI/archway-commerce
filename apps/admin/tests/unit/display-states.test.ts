import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppsViewTabs } from "../../src/app/(admin)/settings/apps/apps-header.tsx";
import { BackupsPanel } from "../../src/app/(admin)/settings/archway/[page]/backups-panel.tsx";
import { InventoryTabs } from "../../src/components/inv-ui/inventory-tabs.tsx";
import { StatusBadge } from "../../src/components/inv-ui/status-badge.tsx";
import { SummaryRow } from "../../src/components/settings-patterns.tsx";

vi.mock("next/navigation", () => ({
  usePathname: () => "/inventory/items/example",
  useRouter: () => ({ refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

describe("Admin navigation and status display", () => {
  it("retains every inventory link and selects By location for the item detail", () => {
    const output = html(createElement(InventoryTabs));
    for (const route of ["", "/levels", "/transfers", "/purchase-orders", "/waitlist"]) {
      expect(output).toContain(`href="/inventory${route}"`);
    }
    expect(output.match(/aria-current="page"/g)).toHaveLength(1);
    expect(output).toMatch(/<a[^>]+aria-current="page"[^>]*>By location<\/a>/);
  });

  it("keeps installed and uninstalled app links distinct", () => {
    const output = html(createElement(AppsViewTabs, { active: "uninstalled" }));
    expect(output).toContain('href="/settings/apps?view=installed"');
    expect(output).toContain('href="/settings/apps?view=uninstalled"');
    expect(output).toMatch(/<a[^>]+aria-current="page"[^>]*>Uninstalled<\/a>/);
  });

  it.each([
    [false, null, "Scheduled backups are off."],
    [true, null, "Next backup time unavailable."],
    [true, "2026-12-30T08:00:00.000Z", "Next backup "],
  ] as const)("distinguishes an enabled schedule from a missing next run (%s, %s)", (enabled, nextRunAt, expected) => {
    const output = html(createElement(BackupsPanel, {
      view: {
        snapshots: [],
        schedule: { enabled, nextRunAt, lastRunAt: null, cadence: "daily", retentionDays: 14 },
        downloads: false,
      },
    }));
    expect(output).toContain(expected);
    if (enabled) expect(output).not.toContain("Scheduled backups are off.");
    if (nextRunAt) expect(output).not.toContain("Next backup time unavailable.");
  });

  it("keeps the status label and the zero in a summary", () => {
    expect(html(createElement(StatusBadge, { tone: "danger", label: "Failed" }))).toContain("Failed");
    const output = html(createElement(SummaryRow, { label: "Locations", value: 0, href: "/settings/locations" }));
    expect(output).toContain(">0<");
    expect(output).toContain('href="/settings/locations"');
  });
});
