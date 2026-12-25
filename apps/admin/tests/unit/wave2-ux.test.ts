import { describe, expect, it } from "vitest";
import {
  buildReportQuerySpec,
  computeComparisonRange,
  computeDelta,
  resolveCompareOption,
} from "../../src/lib/analytics-helpers.ts";
import { collectionRowPatch, customerRowPatch, parseTagsCsv } from "../../src/lib/resource-bulk.ts";
import { PERMISSION_GROUPS, groupSelectionCount } from "../../src/lib/staff-roles.ts";

describe("Wave UX-2 pure helpers", () => {
  it("computes previous period, previous year, weekday-matched previous year, and custom comparison ranges", () => {
    expect(resolveCompareOption("weekday_previous_year")).toBe("weekday_previous_year");
    expect(resolveCompareOption("custom")).toBe("custom");

    expect(computeComparisonRange("2026-12-01", "2026-12-07", "previous_period")).toEqual({
      from: "2026-11-24",
      to: "2026-11-30",
      label: "Previous period",
    });
    expect(computeComparisonRange("2026-12-01", "2026-12-07", "previous_year")).toEqual({
      from: "2025-12-01",
      to: "2025-12-07",
      label: "Previous year",
    });
    expect(computeComparisonRange("2026-12-01", "2026-12-07", "weekday_previous_year")).toEqual({
      from: "2025-12-02",
      to: "2025-12-08",
      label: "Previous year (weekday-matched)",
    });
    expect(computeComparisonRange("2026-12-01", "2026-12-07", "custom", "2026-10-01", "2026-10-07")).toEqual({
      from: "2026-10-01",
      to: "2026-10-07",
      label: "Custom comparison",
    });
    expect(computeComparisonRange("2026-12-01", "2026-12-07", "none")).toBeNull();
  });

  it("computes percentage deltas and readable report query specifications", () => {
    expect(computeDelta(120, 100)).toBeCloseTo(0.2);
    expect(computeDelta(50, 100)).toBeCloseTo(-0.5);
    expect(computeDelta(0, 0)).toBe(0);
    expect(computeDelta(10, 0)).toBeNull();

    const spec = buildReportQuerySpec({
      slug: "sales-over-time",
      metrics: ["total_sales", "orders"],
      dimension: "day",
      from: "2026-12-01",
      to: "2026-12-07",
      interval: "day",
      compareLabel: "Previous period",
      compareFrom: "2026-11-24",
      compareTo: "2026-11-30",
      target: "5000",
    });
    expect(spec).toContain("FROM sales_over_time");
    expect(spec).toContain("COMPARE TO 2026-11-24..2026-11-30");
    expect(spec).toContain("TARGET 5000");
  });

  it("computes hierarchical staff permission group selection counts", () => {
    const ordersGroup = PERMISSION_GROUPS.find((g) => g.id === "orders")!;
    expect(groupSelectionCount(ordersGroup, ["read_orders", "write_orders"], false)).toEqual({ selected: 2, total: 4 });
    expect(groupSelectionCount(ordersGroup, [], true)).toEqual({ selected: 4, total: 4 });
  });

  it("builds minimal PATCH payloads for customer and collection bulk grids", () => {
    expect(parseTagsCsv("vip, wholesale, vip , ")).toEqual(["vip", "wholesale"]);

    const baseCustomer = {
      id: "c1",
      version: 2,
      email: "a@example.com",
      firstName: "Ada",
      lastName: "Lovelace",
      phone: "",
      tags: "vip",
      taxExempt: false,
      note: "",
    };
    expect(customerRowPatch(baseCustomer, { ...baseCustomer })).toBeNull();
    expect(customerRowPatch(baseCustomer, { ...baseCustomer, tags: "vip, repeat", taxExempt: true })).toEqual({
      expectedVersion: 2,
      tags: ["vip", "repeat"],
      taxExempt: true,
    });

    const baseCol = {
      id: "col1",
      version: 4,
      title: "Winter",
      handle: "winter",
      sortOrder: "manual",
      seoTitle: "",
      seoDescription: "",
    };
    expect(collectionRowPatch(baseCol, { ...baseCol })).toBeNull();
    expect(collectionRowPatch(baseCol, { ...baseCol, title: "Winter Sale", seoTitle: "Winter Sale SEO" })).toEqual({
      expectedVersion: 4,
      title: "Winter Sale",
      seo: { title: "Winter Sale SEO", description: null },
    });
  });
});
