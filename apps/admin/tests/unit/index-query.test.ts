import { describe, expect, it } from "vitest";
import {
  activeView,
  addView,
  canonicalQuery,
  filterQuery,
  nextServerSort,
  pageHrefs,
  visiblePage,
  parseServerSort,
  tabHrefWithSort,
} from "../../src/lib/index-query.ts";
import { parseViews, viewKey } from "../../src/lib/views.ts";

describe("filterQuery", () => {
  it("drops paging and empty values and sorts keys", () => {
    expect(filterQuery({ status: "paid", q: " a ", cursor: "c1", back: "x", empty: "" })).toBe("q=a&status=paid");
  });
  it("makes a stored query equal to the live one whatever the key order", () => {
    expect(canonicalQuery("status=paid&q=a")).toBe(filterQuery({ q: "a", status: "paid" }));
  });
});

describe("saved views", () => {
  const view = { id: "v1", name: "Paid", query: "financial_status=paid" };
  it("marks the view whose filters match as active, and none for an unfiltered list", () => {
    expect(activeView([view], { financial_status: "paid", cursor: "z" })?.id).toBe("v1");
    expect(activeView([view], {})).toBeUndefined();
    expect(activeView([view], { financial_status: "refunded" })).toBeUndefined();
  });
  it("saves a named view with canonical query", () => {
    const r = addView([], " Paid ", "status=x&q=a", "id1");
    expect(r).toEqual({ ok: true, views: [{ id: "id1", name: "Paid", query: "q=a&status=x" }] });
  });
  it("refuses empty names, empty filters, duplicates and a ninth view", () => {
    expect(addView([], "", "q=a", "i").ok).toBe(false);
    expect(addView([], "A", "", "i").ok).toBe(false);
    expect(addView([view], "paid", "q=zzz", "i").ok).toBe(false);
    expect(addView([view], "Other", "financial_status=paid", "i").ok).toBe(false);
    const eight = Array.from({ length: 8 }, (_, n) => ({ id: `${n}`, name: `n${n}`, query: `q=${n}` }));
    expect(addView(eight, "More", "q=more", "i").ok).toBe(false);
  });
  it("reads a damaged stored value as no views, and keeps the well-formed ones", () => {
    expect(parseViews("nope")).toEqual([]);
    expect(parseViews(null)).toEqual([]);
    expect(parseViews([{ id: 1 }, { id: "a", name: "n", query: "q=1" }])).toEqual([{ id: "a", name: "n", query: "q=1" }]);
  });
  it("stores each list under its own engine key", () => {
    expect(viewKey("orders")).toBe("views.orders");
  });
});

describe("pageHrefs", () => {
  it("has no previous link on the first page and carries filters into next", () => {
    const r = pageHrefs("/orders", { financial_status: "paid" }, "c2");
    expect(r.prevHref).toBeUndefined();
    expect(r.nextHref).toBe("/orders?financial_status=paid&cursor=c2");
  });
  it("walks forward and back through a cursor trail", () => {
    const p2 = pageHrefs("/orders", { cursor: "c2" }, "c3");
    expect(p2.prevHref).toBe("/orders");
    expect(p2.nextHref).toBe("/orders?cursor=c3&back=c2");
    const p3 = pageHrefs("/orders", { cursor: "c3", back: "c2" }, null);
    expect(p3.prevHref).toBe("/orders?cursor=c2");
    expect(p3.nextHref).toBeUndefined();
  });
  it("preserves sort parameter across next and previous pages and saved views", () => {
    const p1 = pageHrefs("/orders", { sort: "total_desc", status: "open" }, "c2");
    expect(p1.nextHref).toBe("/orders?sort=total_desc&status=open&cursor=c2");
    const p2 = pageHrefs("/orders", { sort: "total_desc", status: "open", cursor: "c2" }, "c3");
    expect(p2.prevHref).toBe("/orders?sort=total_desc&status=open");
    expect(p2.nextHref).toBe("/orders?sort=total_desc&status=open&cursor=c3&back=c2");
    const saved = addView([], "High value open", filterQuery({ status: "open", sort: "total_desc" }), "v-sort");
    expect(saved).toEqual({
      ok: true,
      views: [{ id: "v-sort", name: "High value open", query: "sort=total_desc&status=open" }],
    });
  });
});

describe("server-side sort helpers", () => {
  it("parses and toggles sort keys and preserves active sort across built-in tabs", () => {
    expect(parseServerSort("total_desc")).toEqual({ key: "total", dir: -1 });
    expect(parseServerSort("customer_asc")).toEqual({ key: "customer", dir: 1 });
    expect(parseServerSort(undefined, "date_desc")).toEqual({ key: "date", dir: -1 });
    expect(nextServerSort("total", "date_desc")).toBe("total_desc");
    expect(nextServerSort("total", "total_desc")).toBe("total_asc");
    expect(nextServerSort("total", "total_asc")).toBe("total_desc");
    expect(nextServerSort("customer", "date_desc")).toBe("customer_asc");
    expect(nextServerSort("title", undefined, "title_asc")).toBe("title_desc");
    expect(nextServerSort("products", undefined, "title_asc")).toBe("products_desc");
    expect(nextServerSort("products", "products_desc", "title_asc")).toBe("products_asc");
    expect(tabHrefWithSort("/orders", "status=open", "total_desc")).toBe("/orders?status=open&sort=total_desc");
    expect(tabHrefWithSort("/collections", "kind=smart", "title_desc")).toBe("/collections?kind=smart&sort=title_desc");
    expect(tabHrefWithSort("/orders", "", "total_desc")).toBe("/orders?sort=total_desc");
    expect(tabHrefWithSort("/orders", "status=open", undefined)).toBe("/orders?status=open");
  });
});

it("grows a complete local list without losing filters or saving the display limit", () => {
  const results = Array.from({ length: 12 }, (_, index) => index + 1);
  const first = visiblePage(results, "/discounts", { status: "active" }, 5);
  expect(first.items).toEqual([1, 2, 3, 4, 5]);
  expect(first.moreHref).toBe("/discounts?status=active&shown=10");
  const last = visiblePage(results, "/discounts", { status: "active", shown: "15" }, 5);
  expect(last.items).toEqual(results);
  expect(last.moreHref).toBeUndefined();
  expect(filterQuery({ status: "active", shown: "10" })).toBe("status=active");
  expect(visiblePage(results, "/discounts", { shown: "-7" }, 5).items).toEqual(first.items);
  expect(visiblePage(results, "/discounts", { cursor: "5" }, 5).items).toEqual(results.slice(5));
});
