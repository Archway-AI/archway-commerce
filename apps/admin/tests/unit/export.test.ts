import { describe, expect, it } from "vitest";
import { exportHref } from "../../src/lib/export.ts";

// The export itself is the engine's GET /<resource>/export.csv (src/importer/export-routes.ts): it pages through every
// record with the list's own filters (src/admin/list-filters.ts). The admin only builds the link, through its proxy.
describe("Export links to the engine's paginated, filter-aware CSV export", () => {
  it("keeps the active filters and drops paging, sorting and view state", () => {
    expect(exportHref("orders", { financial_status: "paid", q: "ada", cursor: "c2", sort: "date", dir: "asc" }))
      .toBe("/api/admin/orders/export.csv?financial_status=paid&q=ada");
    expect(exportHref("products", { vendor: "Acme", type: "Shirts", tag: "sale", view: "v1" }))
      .toBe("/api/admin/products/export.csv?vendor=Acme&type=Shirts&tag=sale");
    expect(exportHref("products", {})).toBe("/api/admin/products/export.csv");
    expect(exportHref("gift-cards", { status: "active", enabled: "" })).toBe("/api/admin/gift-cards/export.csv?status=active");
  });
});
