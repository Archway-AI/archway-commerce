import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import InventoryLevelsPage from "../../src/app/(admin)/inventory/levels/page.tsx";
import { LevelsTable } from "../../src/app/(admin)/inventory/levels/levels-table.tsx";
import type { InventoryItem, ItemLevel } from "../../src/lib/inv/types.ts";

const state = vi.hoisted(() => ({ items: vi.fn(), locations: vi.fn(), write: vi.fn() }));
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: async () => ({ principal: { id: "test-staff", orgId: "test-org", consoleStoreId: "test-store" } }),
}));
vi.mock("../../src/lib/inv/reads.ts", () => ({ getItems: state.items, getLocations: state.locations }));
vi.mock("../../src/components/inv-ui/use-invwrite.ts", () => ({
  useInvWrite: () => ({ run: state.write, busy: false, notice: null }),
}));
vi.mock("../../src/components/inv-ui/inventory-tabs.tsx", () => ({ InventoryTabs: () => null }));
vi.mock("../../src/components/inv-ui/page-frame.tsx", () => ({ PageFrame: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../src/components/inv-ui/list-toolbar.tsx", () => ({ ListToolbar: () => null }));
vi.mock("../../src/components/inv-ui/inventory-dialogs.tsx", () => ({
  MoveQuantityDialog: () => null, ThresholdDialog: () => null,
}));
vi.mock("../../src/components/inv-ui/product-thumb.tsx", () => ({ ProductThumb: () => null }));
vi.mock("../../src/components/ui/popover.tsx", () => {
  const content = ({ children }: { children: ReactNode }) => children;
  return { Popover: content, PopoverTrigger: content, PopoverContent: () => null };
});
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => createElement("a", { href }, children),
}));

const counts = {
  available: 0, committed: 0, reserved: 0, incoming: 0, onHand: 0,
  unavailable: { damaged: 0, qualityControl: 0, safetyStock: 0, other: 0, total: 0 },
};
const level = (locationId: string): ItemLevel => ({
  ...counts, locationId, locationName: "Synthetic", version: 1, lowStockThreshold: 0,
});
const item = (levels: ItemLevel[]): InventoryItem => ({
  inventoryItemId: "sample", productId: "test", productTitle: "Synthetic mug", variantTitle: "Standard",
  sku: "TEST-SKU", imageUrl: null, tracked: true, levels, totals: { ...counts, available: 456, onHand: 456 },
});
function table(levels: ItemLevel[], locationId: string | null = "here") {
  return html(createElement(LevelsTable, {
    items: [item(levels)], locationId, locationName: locationId ? "Current" : null, emptyText: "No items",
  }));
}

beforeEach(() => {
  state.items.mockReset().mockResolvedValue({ items: [item([level("here")])], pageInfo: { nextCursor: null } });
  state.locations.mockReset().mockResolvedValue([{ id: "here", name: "Current" }]);
  state.write.mockReset();
});

describe("Inventory location scope", () => {
  it("does not widen an unknown location or reuse its cursors", async () => {
    const page = await InventoryLevelsPage({
      searchParams: Promise.resolve({ location: "other", view: "low", q: "mug", after: "old", back: "start" }),
    });
    const out = html(page);
    expect(state.items).toHaveBeenCalledTimes(1);
    expect(state.items.mock.calls[0]?.[1]).toMatchObject({ locationId: "other" });
    expect(out).toContain("verify this location");
    expect(out).toContain('href="/inventory/levels?q=mug&amp;view=low"');
    expect(out).toContain('href="/inventory/levels?q=mug&amp;view=low&amp;location=here"');
    expect(out).not.toContain("Synthetic mug");
    expect(out).not.toContain("after=");
    expect(out).not.toContain("back=");
    expect(state.write).not.toHaveBeenCalled();
  });

  it.each([
    { name: "missing", rows: [] },
    { name: "foreign", rows: [level("other")] },
    { name: "duplicate", rows: [level("here"), level("here")] },
    { name: "unexpected first row", rows: [level("other"), level("here")] },
  ])("keeps an item visible but withholds unverified quantities and controls for a $name level", ({ rows }) => {
    const out = table(rows);
    expect(out).toContain("Location quantities unavailable");
    expect(out).toContain("TEST-SKU");
    expect(out).not.toContain("456");
    expect(out).not.toContain("Adjust or set");
    expect(out).not.toContain("Select all inventory");
    expect(out).not.toContain("Move quantity");
    expect(state.write).not.toHaveBeenCalled();
  });

  it("retains a genuine zero at a verified location and read-only totals at All locations", () => {
    const local = table([level("here")]);
    expect(local).toContain("Adjust or set available");
    expect(local).toContain('value="0"');
    expect(local).not.toContain("456");
    const all = table([], null);
    expect(all).toContain("456");
    expect(all).not.toContain("Adjust or set");
    expect(state.write).not.toHaveBeenCalled();
  });
});
