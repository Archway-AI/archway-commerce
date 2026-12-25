// Register item 21: the shared index table's states. Each test pins one fix from the ADMINPARITY3 audit.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/orders",
  useSearchParams: () => new URLSearchParams(),
}));

import { IndexTable, type IndexTableProps } from "../../src/components/index-table.tsx";
import { filterQuery } from "../../src/lib/index-query.ts";

const base: IndexTableProps = {
  resource: "orders",
  staffId: "s1",
  columns: [
    { key: "order", label: "Order", sortable: true },
    { key: "total", label: "Total", sortable: true, align: "right" },
  ],
  rows: [{ id: "r1", label: "#1001", cells: { order: "#1001", total: "$20.00" } }],
  params: {},
  views: [],
  tabs: [{ key: "open", label: "Open", query: "status=open" }],
  empty: { icon: "orders", text: "Your orders will show here.", actionLabel: "Create order", actionHref: "/drafts/new" },
} as IndexTableProps;

const render = (over: Partial<IndexTableProps>) => renderToStaticMarkup(createElement(TooltipProvider, null, createElement(IndexTable, { ...base, ...over })));

describe("the metrics strip's date range is not a filter", () => {
  it("is left out of the filter query, like paging", () => {
    expect(filterQuery({ range: "7d" })).toBe("");
    expect(filterQuery({ range: "7d", status: "open" })).toBe("status=open");
  });

  it("keeps All selected and offers no Save as view when only the range is set", () => {
    const html = render({ params: { range: "7d" }, serverSort: true, defaultSort: "date_desc" });
    expect(html).toMatch(/aria-selected="true"[^>]*>All</);
    expect(html).not.toContain("Save as view");
  });

  it("an empty list with only a range says the list is empty, not that filters matched nothing", () => {
    const html = render({ params: { range: "7d" }, rows: [] });
    expect(html).toContain("Your orders will show here.");
    expect(html).not.toContain("No results match these filters.");
  });
});

describe("a list that failed to load", () => {
  it("shows the error with a Try again button and no empty state or create button under it", () => {
    const html = render({ rows: [], error: "engine down", params: { status: "open" } });
    expect(html).toContain("load this list");
    expect(html).toMatch(/<button[^>]*>Try again<\/button>/);
    expect(html).not.toContain('data-testid="index-empty"');
    expect(html).not.toContain("Create order");
    expect(html).not.toContain("Clear filters");
  });
});

describe("a server-sorted list", () => {
  it("marks the sorted column with aria-sort and an arrow", () => {
    const html = render({ params: { sort: "total_asc" }, serverSort: true, defaultSort: "date_desc" });
    expect(html).toMatch(/aria-sort="ascending"[^>]*>(?:(?!<\/th>).)*Total/);
    expect(html).toContain("↑");
  });
});

describe("mobile pagination layout", () => {
  it.each([
    ["products", 6, "min-w-3xl"],
    ["subscriptions", 5, "min-w-xl"],
    ["discounts", 7, "min-w-3xl"],
  ] as const)("keeps %s columns readable inside the scrolling area", (resource, count, width) => {
    const columns = Array.from({ length: count }, (_, i) => ({ key: String(i), label: `Column ${i}` }));
    const html = render({ resource, columns });
    expect(html).toContain('class="relative min-w-0 max-w-full overflow-x-auto"><table');
    expect(html.slice(html.indexOf("<table"), html.indexOf("<thead"))).toContain(width);
    expect(html).toContain(`Column ${count - 1}`);
  });

  it("renders pagination outside the horizontal scroll container", () => {
    const html = render({ prevHref: "/orders?page=1", nextHref: "/orders?page=3" });
    const scrollIdx = html.indexOf("overflow-x-auto");
    const tableEndIdx = html.indexOf("</table>", scrollIdx);
    const navIdx = html.indexOf('aria-label="Pagination"');
    expect(scrollIdx).toBeGreaterThan(-1);
    expect(tableEndIdx).toBeGreaterThan(scrollIdx);
    expect(navIdx).toBeGreaterThan(tableEndIdx);
    const between = html.slice(tableEndIdx + "</table>".length, navIdx);
    expect(between).toContain("</div>");
  });

  it("renders row checkboxes whenever selectionLinks are provided", () => {
    const html = render({
      selectionLinks: [{ label: "Print packing slips", action: "orders.packing_slips", href: "/orders/packing-slips", param: "orders", useLinkValue: true }],
    });
    expect(html).toContain('aria-label="Select all on page"');
    expect(html).toContain('aria-label="Select #1001"');
  });
});
