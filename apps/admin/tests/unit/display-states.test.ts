import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppsViewTabs } from "../../src/app/(admin)/settings/apps/apps-header.tsx";
import { BackupsPanel } from "../../src/app/(admin)/settings/archway/[page]/backups-panel.tsx";
import { LocalDeliveryLocation } from "../../src/app/(admin)/settings/local-delivery/local-delivery-forms.tsx";
import { InventoryTabs } from "../../src/components/inv-ui/inventory-tabs.tsx";
import { StatusBadge } from "../../src/components/inv-ui/status-badge.tsx";
import { SummaryList, SummaryRow } from "../../src/components/settings-patterns.tsx";
import { Field, SectionCard, SettingsFrame } from "../../src/components/settings-screen.tsx";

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

describe("Shared settings sections", () => {
  it("keeps section anchors, headings and action destinations above the summary", () => {
    const locations = {
      label: "Location details",
      children: createElement(SummaryRow, { label: "Primary", value: "LongWarehouseNameWithoutSpaces" }),
    };
    const output = html(createElement(SectionCard, {
      id: "locations",
      title: "Fulfill from",
      description: "Available locations",
      actions: createElement("a", { href: "/settings/locations" }, "Manage locations"),
    }, createElement(SummaryList, locations)));
    expect(output).toMatch(/<section[^>]*id="locations"[^>]*aria-label="Fulfill from"/);
    expect(output).toContain('data-slot="card-header"');
    expect(output).toMatch(/<h2[^>]*>Fulfill from<\/h2>/);
    expect(output).toContain("Available locations");
    expect(output).toContain('href="/settings/locations"');
    expect(output).toContain('aria-label="Location details"');
    expect(output).toContain("Manage locations");
    expect(output.indexOf("Manage locations")).toBeLessThan(output.indexOf("LongWarehouseNameWithoutSpaces"));
    expect(output.match(/<a\b/g)).toHaveLength(1);
    expect(output).not.toContain("<button");
  });

  it("keeps a headerless list distinct from a titled card without changing row actions", () => {
    const onClick = vi.fn();
    const rows = createElement(SummaryList, null,
      createElement(SummaryRow, { label: "Locations", value: 0 }),
      createElement(SummaryRow, { label: "General profile", href: "/settings/shipping/profiles/general" }),
      createElement(SummaryRow, { label: "Pickup in store", onClick }),
    );
    const output = html(createElement(SectionCard, null, rows));
    expect(output).not.toContain('data-slot="card-header"');
    expect(output.match(/<li\b/g)).toHaveLength(3);
    expect(output).toContain(">0<");
    expect(output.match(/<a\b/g)).toHaveLength(1);
    expect(output).toContain('href="/settings/shipping/profiles/general"');
    expect(output.match(/<button type="button"/g)).toHaveLength(1);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("keeps labels and disabled fields intact and replaces help with a visible alert on error", () => {
    const render = (error?: string) => {
      const field = {
        label: "Store name", htmlFor: "name", hint: "Contact an owner", error,
        children: createElement("input", { id: "name", disabled: true }),
      };
      return html(createElement(SectionCard, { title: "General" }, createElement(Field, field)));
    };
    const disabled = render();
    expect(disabled).toContain('for="name"');
    expect(disabled).toMatch(/<input[^>]*id="name"[^>]*disabled/);
    expect(disabled).toContain("Contact an owner");
    expect(disabled).not.toContain('role="alert"');
    const invalid = render("Name is unavailable");
    expect(invalid).toMatch(/role="alert"[^>]*>Name is unavailable/);
    expect(invalid).not.toContain("Contact an owner");
  });
});

describe("Readable settings tables", () => {
  it("keeps local delivery zones scrollable without splitting names into letters", () => {
    const delivery = createElement(LocalDeliveryLocation, {
      currency: "USD",
      view: {
        locationId: "test", locationName: "LongWarehouseNameWithoutSpaces",
        settings: { enabled: true, instructions: "", latitude: null, longitude: null, version: 1 },
        zones: [{
          id: "one", name: "Downtown", kind: "postcodes", country: "US", postcodes: ["00000"],
          radiusKm: null, priceMinor: "0", minOrderMinor: null, active: true, version: 1,
        }],
      },
    });
    const frame = { title: "Local delivery", children: delivery };
    const output = html(createElement(SettingsFrame, frame));
    const root = output.slice(0, output.indexOf(">"));
    expect(root).toContain("wrap-anywhere");
    expect(root).toContain("[&amp;_table]:wrap-normal");
    expect(output).toContain("LongWarehouseNameWithoutSpaces");
    expect(output).toMatch(/<div class="[^"]*overflow-x-auto[^"]*"><table\b/);
    expect(output).toContain("Downtown");
  });

  it("also protects snapshot counts in a standalone section card", () => {
    const output = html(createElement(BackupsPanel, {
      view: {
        schedule: { enabled: false, cadence: "daily", retentionDays: 14, lastRunAt: null, nextRunAt: null },
        downloads: false,
        snapshots: [{
          id: "snapshot", trigger: "manual", status: "completed", tableCount: 1, rowCount: "1234567",
          byteSize: "512", manifestSha256: null, errorCode: null, createdAt: "2026-01-02T12:00:00Z",
          completedAt: "2026-01-02T12:01:00Z", expiresAt: null, downloadUrl: null,
        }],
      },
    }));
    const card = output.match(/<section aria-label="Snapshot history"[^>]*>/)?.[0];
    expect(card).toContain("wrap-anywhere");
    expect(card).toContain("[&amp;_table]:wrap-normal");
    expect(output).toMatch(/<div class="[^"]*overflow-x-auto[^"]*"><table\b/);
    expect(output).toContain(">1,234,567<");
  });
});
