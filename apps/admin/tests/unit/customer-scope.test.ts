import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IndexTable, type IndexTableProps } from "../../src/components/index-table.tsx";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import Customers from "../../src/app/(admin)/customers/page.tsx";
import Detail from "../../src/app/(admin)/customers/[id]/page.tsx";

const state = vi.hoisted(() => ({
  read: vi.fn<(path: string) => unknown>(),
  principal: { id: "staff", orgId: "org", consoleStoreId: "store", role: "staff", currency: "GBP" },
}));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: () => ({ principal: state.principal }) }));
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: () => [] }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: () => "UTC" }));
vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: (_session: unknown, path: string) => state.read(path),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(),
}));

const customers = [
  { id: "none", version: 2, ordersCount: 0, totalSpentMinor: "0" },
  { id: "one", version: 2, ordersCount: 1, totalSpentMinor: "-1", currency: "JPY" },
  { id: "two", version: 2, ordersCount: 2, totalSpentMinor: null },
  { id: "unknown", version: 2 },
  { id: "bad", version: 2, ordersCount: 2.2, totalSpentMinor: "1.01" },
];
const nextCursor = "00000000-0000-4000-8000-000000000012";
const result = (rows: unknown[]) => ({ ok: true, data: { customers: rows, pageInfo: { hasNextPage: true, nextCursor } } });
beforeEach(() => {
  state.principal = { id: "staff", orgId: "org", consoleStoreId: "store", role: "staff", currency: "GBP" };
  state.read.mockReset().mockReturnValue(result(customers));
});

async function list(params: Record<string, string> = {}) {
  const page = await Customers({ searchParams: Promise.resolve(params) });
  const children: ReactNode = page.props.children;
  const table = Children.toArray(children).find((child): child is ReactElement<IndexTableProps> =>
    isValidElement<IndexTableProps>(child) && child.type === IndexTable);
  if (!table) throw Error("Missing customer table");
  return { ...table.props, scope: table.key, output: html(createElement(TooltipProvider, null, children)) };
}

describe("Customer list", () => {
  it.each([["0", "none"], ["1", "one"], ["2", "two"]] as const)("keeps %s local to this page", async (orders, id) => {
    const page = await list({ orders, q: "orchard", tag: "local", marketing: "subscribed" });
    expect(state.read.mock.calls).toEqual([["/customers?first=20&redacted=false&includeStats=true&includeDefaultAddress=true&q=orchard&marketing=subscribed&tag=local"]]);
    expect(page.rows.map(r => r.id)).toEqual([id]);
    expect(page.selectAllConfig).toBeUndefined();
    expect(page.output).toContain("Select all on page");
    expect(page.output).not.toContain("Selection options");
    expect(page.output).toContain("Exports ignore this filter");
    expect(page.output).toContain("unavailable order counts");
  });

  it("keeps another page reachable even when this filtered page is empty", async () => {
    state.read.mockReturnValue(result(customers.slice(0, 1)));
    const page = await list({ orders: "2" });
    expect(page.output).toContain("No customers match on this page.");
    expect(page.output).toContain("Next page");
    expect(page.nextHref).toContain("orders=2");
    expect(page.nextHref).toContain(nextCursor);
    expect(page.output).not.toContain("No results match these filters.");
  });

  it("rejects invalid filters and does not label a read failure as empty", async () => {
    const invalid = await list({ orders: "other" });
    expect(invalid.rows).toHaveLength(0);
    expect(invalid.output).toContain("Choose a valid number");
    expect(invalid.selectAllConfig).toBeUndefined();
    state.read.mockReturnValue({ ok: false, error: "Unavailable" });
    const failed = await list({ orders: "0" });
    expect(failed.output).toContain("Try again");
    expect(failed.output).not.toContain("No customers match");
  });

  it("keeps server filters and the shop's net units including real zero, negative and unknown", async () => {
    const page = await list({ q: "one", marketing: "subscribed", tag: "sample" });
    expect(page.selectAllConfig?.query).toEqual({ redacted: "false", q: "one", marketing: "subscribed", tag: "sample" });
    expect(page.output).toContain("Selection options");
    expect(page.output).toContain("GBP 0.00");
    expect(page.output).toContain("GBP -0.01");
    expect(page.output).not.toContain("JPY");
    expect(page.output.match(/Amount unavailable/g)).toHaveLength(3);
    expect(page.rows[3]?.sort).not.toHaveProperty("orders");
    expect(page.rows[2]?.sort).not.toHaveProperty("spent");
    expect(page.rows[1]?.sort?.spent).toBeLessThan(Number(page.rows[0]?.sort?.spent));
  });

  it("preserves adjacent large minor units and withholds sort keys for unconfirmed currency", async () => {
    state.read.mockReturnValue(result([{ id: "a", totalSpentMinor: "9007199254740993" }, { id: "b", totalSpentMinor: "9007199254740992" }]));
    const page = await list();
    expect(page.output).toContain("GBP 90,071,992,547,409.93");
    expect(page.rows.map(r => r.sort?.spent)).toEqual([1, 0]);
    state.principal.currency = "";
    const missing = await list();
    expect(missing.output).toContain("Currency unavailable");
    expect(missing.rows[0]?.sort).not.toHaveProperty("spent");
  });

  it("resets the result for a new operator or query but keeps it through a row refresh", async () => {
    const first = await list();
    expect((await list()).scope).toBe(first.scope);
    for (const params of [{ orders: "2" }, { cursor: nextCursor }, { q: "other" }, { tag: "new" }]) {
      expect((await list(params)).scope).not.toBe(first.scope);
    }
    for (const key of ["orgId", "consoleStoreId", "id", "role"] as const) {
      const original = state.principal[key];
      state.principal[key] = "changed";
      expect((await list()).scope).not.toBe(first.scope);
      state.principal[key] = original;
    }
    expect((await list({ tag: "kept" })).scope).not.toBe((await list({ tag: "kept " })).scope);
    state.read.mockReturnValue(result(customers.slice(1)));
    expect((await list()).scope).toBe(first.scope);
  });
});

const order = (number: number, currency: string | null, totalMinor: string | null) => ({
  number, currency, totals: { totalMinor }, created: "2026-01-04T10:20:00Z", status: "open",
  financialStatus: "paid", fulfillmentStatus: "fulfilled", email: "test@example.invalid", lineCount: 1,
});
const orders = (rows: unknown[], more = false) => ({ ok: true, data: {
  orders: rows, pageInfo: { hasNextPage: more, nextCursor: more ? nextCursor : null },
} });
const unavailable = { ok: false, error: "Unavailable" };
async function detail(byId: unknown, byEmail: unknown = unavailable, redacted = false) {
  state.read.mockImplementation(path => {
    if (path === "/customers/c") return { ok: true, data: redacted ? { id: "c", redacted } : { id: "c", email: "test@example.invalid" } };
    if (path === "/orders?customer_id=c&limit=50") return byId;
    if (path === "/orders?email=test%40example.invalid&limit=50") return byEmail;
    if (path === "/customers?first=20") return result([]);
    if (path === "/subscription-contracts?customerId=c" || path === "/metafield-definitions?ownerType=CUSTOMER"
      || path === "/metafields?ownerType=CUSTOMER&ownerId=c") return unavailable;
    throw Error("Unexpected read");
  });
  const page = await Detail({ params: Promise.resolve({ id: "c" }) });
  const layout: ReactElement<{ main: ReactNode }> = page.props.children;
  return html(createElement(TooltipProvider, null, layout.props.main));
}

describe("Customer order amounts", () => {
  it("names the gross order subset and excludes cancelled orders", async () => {
    const output = await detail(orders([order(1, "JPY", "101"), order(2, "JPY", "202"), { ...order(3, "USD", "11"), status: "cancelled" }], true));
    expect(output).toContain("Total of orders shown");
    expect(output).toContain("JPY 303");
    expect(output).toContain("More orders may exist");
    expect(output).not.toContain("USD");
    expect(state.read).toHaveBeenCalledTimes(6);
  });
  it("keeps individual currencies and exact cents without adding them together", async () => {
    const output = await detail(orders([order(1, "USD", "9007199254740991"), order(2, "JPY", "501")]));
    expect(output).toContain("Mixed currencies");
    expect(output).toContain("USD 90,071,992,547,409.91");
    expect(output).toContain("JPY 501");
    expect(output).not.toContain("GBP");
  });
  it.each([
    [null, "12", "Currency unavailable"], ["BHD", "2", "Currency unavailable"],
    ["GBP", "", "Amount unavailable"], ["GBP", "2e3", "Amount unavailable"], ["USD", null, "Amount unavailable"],
  ] as const)("does not invent an amount for %s and %s", async (currency, minor, label) => {
    const output = await detail(orders([order(1, currency, minor)]));
    expect(output.match(new RegExp(label, "g"))).toHaveLength(3);
    expect(output).not.toContain("$");
  });
  it("keeps the existing exact-email subset distinct and marks limited results", async () => {
    const output = await detail(unavailable, orders([order(1, "USD", "123"), { ...order(2, "USD", "456"), email: "other@example.invalid" }], true));
    expect(output).toContain("Only exact email matches");
    expect(output).toContain("USD 1.23");
    expect(output).not.toContain("USD 4.56");
    expect(state.read).toHaveBeenCalledTimes(7);
  });
  it("keeps a failed lookup distinct from an empty, cancelled or redacted history", async () => {
    const error = await detail(unavailable);
    expect(error).toContain("Order history is unavailable.");
    expect(error).not.toContain(">0<");
    const cancelled = await detail(orders([{ ...order(1, "GBP", "100"), status: "cancelled" }]));
    expect(cancelled).toContain("No non-cancelled orders");
    state.read.mockClear();
    const hidden = await detail(orders([]), unavailable, true);
    expect(hidden).toContain("personal details were erased");
    expect(state.read).toHaveBeenCalledTimes(6);
  });
});
