import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import ProductsPage from "../../src/app/(admin)/products/page.tsx";
import { IndexTable, type IndexTableProps } from "../../src/components/index-table.tsx";

const state = vi.hoisted(() => ({ variants: [] as unknown[], reads: [] as string[] }));
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: () => ({ principal: { id: "staff", role: "staff", currency: "GBP" } }),
}));
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: () => [] }));
vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: (_session: unknown, path: string) => {
    state.reads.push(path);
    if (path === "/collections?limit=100") return { ok: true, data: { collections: [] } };
    if (path !== "/products?first=20&sort=created_desc") throw Error("Unexpected read");
    const products = ["active", "draft"].map(status => ({
      id: status, status, title: "Orchard", version: 3, variants: state.variants,
    }));
    return { ok: true, data: { products, pageInfo: { hasNextPage: false, nextCursor: null } } };
  },
}));

async function cells(variants: unknown[]) {
  state.variants = variants;
  state.reads = [];
  const page = await ProductsPage({ searchParams: Promise.resolve({}) });
  const children: ReactNode = page.props.children;
  const table = Children.toArray(children).find((child): child is ReactElement<IndexTableProps> =>
    isValidElement<IndexTableProps>(child) && child.type === IndexTable);
  if (!table || !table.props.rows[0]) throw Error("No product row");
  expect(state.reads).toEqual(["/products?first=20&sort=created_desc", "/collections?limit=100"]);
  const first = table.props.rows[0].cells;
  return { inventory: html(first.inventory), title: html(first.title), rows: table.props.rows };
}

const untracked = { id: "uncounted", onHand: null, available: null, committed: null, reserved: null };

describe("Inventory labels on Products", () => {
  it("prefers the reported sellable figure over shelf stock and retains the variant count", async () => {
    const { inventory, title } = await cells([
      { id: "a", available: 22, onHand: 25, committed: 2, reserved: 1 },
      { id: "b", available: 0, onHand: 10, committed: 10 },
    ]);
    expect(inventory).toContain("22 in stock");
    expect(inventory).toContain("for 2 variants");
    expect(inventory).not.toContain("35");
    expect(inventory).toContain("whitespace-normal");
    expect(title).toContain("2 variants");
    expect(title).toContain('href="/products/active"');
  });

  it("gives sellable and on-hand figures their own basis and coverage", async () => {
    const { inventory } = await cells([{ available: 2, onHand: 6 }, { onHand: 9 }, untracked, {}]);
    expect(inventory).toContain("2 in stock");
    expect(inventory).toContain("9 on hand");
    expect(inventory.match(/for 1 variant/g)).toHaveLength(3);
    expect(inventory).toContain("1 variant not tracked");
    expect(inventory).toContain("Inventory unavailable for 1 variant");
    expect(inventory).not.toContain("11 in stock");
  });

  it.each([0, -5])("preserves a reported count of %s even with a higher shelf count", async available => {
    const { inventory } = await cells([{ available, onHand: 8 }]);
    expect(inventory).toContain(`${available} in stock`);
    expect(inventory).toContain("text-danger");
    expect(inventory).not.toContain("on hand");
  });

  it("keeps untracked, missing, malformed and on-hand-only rows distinct", async () => {
    expect((await cells([untracked])).inventory).toContain("Inventory not tracked");
    expect((await cells([])).inventory).toContain("Inventory unavailable");
    expect((await cells([{ available: "0" }])).inventory).toContain("Inventory unavailable");
    const { inventory } = await cells([{ available: null, onHand: 0 }]);
    expect(inventory).toContain("0 on hand");
    expect(inventory).not.toContain("in stock");
  });

  it("shows a real option and never guesses channel or catalog counts from status", async () => {
    const { title, rows } = await cells([{ available: 1, title: "Medium" }]);
    expect(title).toContain("Medium");
    expect((await cells([{ title: "Default Title" }])).title).not.toContain("Default Title");
    for (const row of rows) {
      for (const key of ["channels", "catalogs"]) {
        expect(html(createElement("div", null, row.cells[key]))).toContain("Not reported");
      }
    }
  });
});
