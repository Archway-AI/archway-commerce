import { describe, expect, it } from "vitest";
import {
  createHistory,
  parseInitialPreviewPage,
  pushHistory,
  redoHistory,
  undoHistory,
} from "../../src/app/(admin)/settings/checkout/theme/theme-history.ts";
import { buildRecoveryCartUrl } from "../../src/lib/abandoned-checkouts.ts";
import { discountShareUrl, duplicateDiscountState } from "../../src/lib/discount-form.ts";
import type { DiscountView } from "../../src/lib/engine-types.ts";
import { activeExportFilters, exportScopedHref } from "../../src/lib/export.ts";
import { groupByLocalDay } from "../../src/lib/finance.ts";
import { breadcrumbsForPath, navForRole } from "../../src/lib/nav.ts";

describe("Wave UX-1 pure helpers", () => {
  it("supports theme editor undo/redo history and initial page query parsing", () => {
    let h = createHistory("light");
    h = pushHistory(h, "dark");
    h = pushHistory(h, "custom");
    expect(h.present).toBe("custom");
    expect(h.past).toEqual(["light", "dark"]);

    h = undoHistory(h);
    expect(h.present).toBe("dark");
    expect(h.future).toEqual(["custom"]);

    h = redoHistory(h);
    expect(h.present).toBe("custom");
    expect(h.future).toEqual([]);

    expect(parseInitialPreviewPage("order-status")).toBe("Order status");
    expect(parseInitialPreviewPage("thank_you")).toBe("Thank you");
    expect(parseInitialPreviewPage("email")).toBe("Email");
    expect(parseInitialPreviewPage(undefined)).toBe("Checkout");
  });

  it("builds duplicate discount drafts and shareable promote URLs", () => {
    const src: DiscountView = {
      id: "d1",
      method: "code",
      code: "SUMMER20",
      title: "Summer 20% off",
      kind: "percentage",
      class: "order",
      percentOff: "20",
      amountOffMinor: null,
      currency: "USD",
      appliesTo: "all",
      productIds: [],
      collectionIds: [],
      buyQuantity: null,
      getQuantity: null,
      getAppliesTo: "all",
      getProductIds: [],
      getCollectionIds: [],
      countries: [],
      maxShippingMinor: null,
      customerIds: [],
      minSubtotalMinor: "5000",
      minQuantity: 0,
      usageLimit: 100,
      oncePerCustomer: true,
      combinesWith: { product: true, order: false, shipping: true },
      usedCount: 12,
      active: true,
      startsAt: "2026-06-01T00:00:00Z",
      endsAt: null,
      version: 3,
    };

    const dup = duplicateDiscountState(src, "USD");
    expect(dup.code).toBe("");
    expect(dup.title).toBe("Summer 20% off (copy)");
    expect(dup.value).toBe("20");
    expect(dup.oncePerCustomer).toBe(true);

    expect(discountShareUrl("shop.example.com", "SUMMER20")).toBe(
      "https://shop.example.com/discount/SUMMER20",
    );
    expect(discountShareUrl("https://shop.example.com/", "SUMMER 20", "collections/all")).toBe(
      "https://shop.example.com/discount/SUMMER%2020?redirect=%2Fcollections%2Fall",
    );
    expect(discountShareUrl(null, "SUMMER20")).toBeNull();
  });

  it("builds storefront cart recovery URLs for abandoned checkouts", () => {
    expect(buildRecoveryCartUrl("shop.example.com", "#1042")).toBe(
      "https://shop.example.com/cart?recovery=%231042",
    );
    expect(buildRecoveryCartUrl("https://shop.example.com/")).toBe("https://shop.example.com/cart");
    expect(buildRecoveryCartUrl(null, "#1042")).toBeNull();
  });

  it("groups multiple same-day payouts under one calendar day in shop timezone", () => {
    const payouts = [
      { id: "p1", arrivalDate: "2026-12-15T18:00:00Z" },
      { id: "p2", arrivalDate: "2026-12-15T09:00:00Z" },
      { id: "p3", arrivalDate: "2026-12-14T15:00:00Z" },
    ];
    const groups = groupByLocalDay(payouts, (p) => p.arrivalDate, "America/Chicago");
    expect(groups.map((g) => ({ day: g.day, count: g.items.length }))).toEqual([
      { day: "2026-12-15", count: 2 },
      { day: "2026-12-14", count: 1 },
    ]);
  });

  it("computes scoped CSV export hrefs and active filters", () => {
    const params = { q: "mug", status: "active", cursor: "abc", sort: "title" };
    expect(activeExportFilters(params)).toEqual([
      ["q", "mug"],
      ["status", "active"],
    ]);
    expect(exportScopedHref("inventory", params, "filtered")).toBe("/api/admin/inventory/export.csv?q=mug&status=active");
    expect(exportScopedHref("inventory", params, "all")).toBe("/api/admin/inventory/export.csv");
  });

  it("includes Metaobjects in Content nav and preserves settings vs content breadcrumbs", () => {
    const contentNav = navForRole("owner")
      .flatMap((g) => g.items)
      .find((item) => item.id === "content");
    expect(contentNav?.children?.some((c) => c.href === "/content/metaobjects")).toBe(true);
    expect(breadcrumbsForPath("/content/metaobjects").map((c) => c.label)).toEqual(["Home", "Content", "Content types"]);
    expect(breadcrumbsForPath("/settings/custom-data/metaobjects").map((c) => c.label)).toEqual([
      "Home",
      "Settings",
      "Metafields and metaobjects",
      "Metaobject definitions",
    ]);
  });
});
