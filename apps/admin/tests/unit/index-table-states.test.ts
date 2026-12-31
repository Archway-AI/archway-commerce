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
    expect(html).toMatch(/aria-current="page"[^>]*>All</);
    expect(html).not.toContain("Save as view");
  });

  it("an empty list with only a range says the list is empty, not that filters matched nothing", () => {
    const html = render({ params: { range: "7d" }, rows: [] });
    expect(html).toContain("Your orders will show here.");
    expect(html).not.toContain("No orders match");
  });
});

describe("a list that failed to load", () => {
  it("shows the error with a Try again button and no empty state or create button under it", () => {
    const html = render({ rows: [], error: "engine down", params: { status: "open" } });
    expect(html).toContain("Orders did not load");
    expect(html).toMatch(/<button[^>]*>Try again<\/button>/);
    expect(html).not.toContain('data-testid="index-empty"');
    expect(html).not.toContain("Create order");
    expect(html).not.toContain("Clear filters");
  });
});

describe("a server-sorted list", () => {
  it("announces the sorted column and direction with an arrow", () => {
    const html = render({ params: { sort: "total_asc" }, serverSort: true, defaultSort: "date_desc" });
    expect(html).toMatch(/<th [^>]*aria-sort="ascending"[^>]*><button[^>]*>Total<\/button>/);
    expect(html).toContain('aria-label="Sort, Total ascending"');
    expect(html).toContain("↑");
  });
});

describe("mobile pagination layout", () => {
  it.each([
    ["products", 6],
    ["subscriptions", 5],
    ["discounts", 7],
  ] as const)("keeps %s columns in the responsive table", (resource, count) => {
    const columns = Array.from({ length: count }, (_, i) => ({ key: String(i), label: `Column ${i}` }));
    const html = render({ resource, columns });
    expect(html).toContain('data-slot="data-table"');
    expect(html).toContain('data-wide="true"');
    expect(html).toContain('data-phone="primary"');
    expect(html).toContain(`Column ${count - 1}`);
  });

  it("renders pagination outside the responsive table", () => {
    const html = render({ prevHref: "/orders?page=1", nextHref: "/orders?page=3" });
    const scrollIdx = html.indexOf('data-slot="data-table"');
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
    expect(html).toContain('aria-label="Select all rows"');
    expect(html).toContain('aria-label="Select #1001"');
  });
});

it("offers import on the first day only and clears the complete order query", () => {
  const empty = { ...base.empty, showImport: true };
  expect(render({ rows: [], empty })).toContain('href="/settings/migrate-from-shopify"');
  expect(render({ rows: [] })).not.toContain("Import from Shopify");
  const filtered = render({ rows: [], empty, params: { q: "absent", status: "open" } });
  expect(filtered).toContain("Nothing matches “absent” in open orders.");
  expect(filtered).toMatch(/No orders match.*href="\/orders"[^>]*>Clear search/s);
  expect(filtered).not.toContain("Import from Shopify");
});

it("only counts the whole list when there is no other page", () => {
  for (const resource of ["customers", "drafts", "returns"]) {
    expect(render({ resource })).toContain(`1 of 1 ${resource}`);
    expect(render({ resource, nextHref: "/next" })).not.toContain("1 of 1");
    expect(render({ resource, prevHref: "/previous" })).not.toContain("1 of 1");
  }
});

it("keeps the reason for an order access refusal visible", () => {
  const markup = render({ rows: [], error: "You need permission to view orders." });
  expect(markup).toContain("You need permission to view orders.");
  expect(markup).not.toContain("could not reach Commerce");
});

it("keeps an applied requester in the filter menu even when absent from this page", () => {
  const html = render({
    resource: "approvals", params: { requester: "past" },
    filters: [{ key: "requester", label: "Requested by", type: "select", options: [{ label: "Alex", value: "a" }] }],
  });
  expect(html).toMatch(/role="combobox"[^>]*aria-label="Requested by"/);
  expect(html).toContain("Requested by past");
  expect(html).toContain("Save as view");
});

it("puts the phone list tools in a compact labelled action", () => {
  const html = render({});
  expect(html).toContain('aria-label="Search, filters and totals"');
  expect(html).toContain('aria-expanded="false"');
});

it("leaves named transaction periods in the date menu and retains custom date chips", () => {
  const dates = {
    resource: "transactions",
    controls: "Last 30 days",
    params: { from: "2026-11-28", to: "2026-12-27" },
    filters: [{ key: "from", label: "From", type: "date" }, { key: "to", label: "To", type: "date" }],
  } satisfies Partial<IndexTableProps>;
  const preset = render({ ...dates, namedDateRange: true });
  expect(preset).toContain("Last 30 days");
  expect(preset).not.toContain('data-testid="filter-chips"');
  expect(render({ ...dates, controls: "Custom dates" })).toContain('data-testid="filter-chips"');
});
