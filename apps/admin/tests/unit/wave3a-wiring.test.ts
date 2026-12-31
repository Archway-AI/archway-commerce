import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProductStatusBadge } from "../../src/components/badges.tsx";
import {
  buildStorePagePath,
  extractStorePageItems,
  mergeStoreSelected,
} from "../../src/lib/index-selection.ts";
import { COLUMN_GROUPS, columns, DEFAULT_HIDDEN_COLUMNS } from "../../src/app/(admin)/products/bulk/bulk-edit.ts";

describe("wave 3a zero-DDL admin UX wiring", () => {
  it("renders Unlisted product status badge cleanly", () => {
    const html = renderToStaticMarkup(createElement(ProductStatusBadge, { status: "unlisted" }));
    expect(html).toContain("Unlisted");
  });

  it("builds paginated store-wide select-all queries with active filters", () => {
    const first = buildStorePagePath(
      { listPath: "/products", responseKey: "products", query: { status: "unlisted", q: "tee", vendor: "" } },
      null,
      100,
    );
    expect(first).toBe("/products?limit=100&status=unlisted&q=tee");
    const next = buildStorePagePath(
      { listPath: "/orders", responseKey: "orders", query: { status: "open" }, linkField: "number" },
      "cur_2",
      50,
    );
    expect(next).toBe("/orders?limit=50&status=open&cursor=cur_2");
  });

  it("extracts versioned IDs and link values and caps store selection cleanly", () => {
    const page1 = extractStorePageItems(
      {
        orders: [
          { id: "o-1", version: 3, number: 1001 },
          { id: "o-2", number: 1002 },
        ],
        pageInfo: { hasNextPage: true, nextCursor: "c-2" },
      },
      { listPath: "/orders", responseKey: "orders", linkField: "number" },
    );
    expect(page1).toEqual({
      items: [
        { id: "o-1", version: 3, linkValue: "1001" },
        { id: "o-2", version: 1, linkValue: "1002" },
      ],
      nextCursor: "c-2",
    });

    const merged = mergeStoreSelected(
      page1.items,
      [
        { id: "o-2", version: 1, linkValue: "1002" },
        { id: "o-3", version: 2, linkValue: "1003" },
        { id: "o-4", version: 1, linkValue: "1004" },
      ],
      3,
    );
    expect(merged.capped).toBe(true);
    expect(merged.items.map((x) => x.id)).toEqual(["o-1", "o-2", "o-3"]);
  });

  it("includes every bulk product column in a named picker group and defaults secondary columns hidden", () => {
    const grouped = COLUMN_GROUPS.flatMap((g) => g.fields);
    expect(new Set(grouped).size).toBe(columns.length);
    for (const col of DEFAULT_HIDDEN_COLUMNS) {
      expect(columns).toContain(col);
    }
    expect(columns).toContain("barcode");
    expect(columns).toContain("costMinor");
    expect(columns).toContain("categoryId");
    expect(columns).toContain("seoTitle");
    expect(columns).toContain("seoDescription");
    expect(columns).toContain("inventoryTracked");
    expect(columns).toContain("requiresShipping");
  });
});

it("keeps names and balances for confirmations that include other pages", () => {
  expect(extractStorePageItems({ giftCards: [{ id: "a", lastCharacters: "45AB", balance: { amount: "10.00", currencyCode: "USD" } }] },
    { listPath: "/gift-cards", responseKey: "giftCards" }).items[0]?.label).toBe("Ending 45AB · 10.00 USD");
  expect(extractStorePageItems({ customers: [{ id: "b", firstName: "A", email: "a@example.org" }] },
    { listPath: "/customers", responseKey: "customers" }).items[0]?.label).toContain("a@example.org");
});
