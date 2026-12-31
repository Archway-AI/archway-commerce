import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BulkEditor } from "./bulk-editor.tsx";
import {
  applyFillRange,
  applyPasteGrid,
  categoryOptionsForBulk,
  COLUMN_GROUPS,
  columns,
  DEFAULT_HIDDEN_COLUMNS,
  gridRows,
  prepareBatch,
  selectionBounds,
  toggleCollapsedProduct,
  visibleGridRows,
  type BulkProduct,
} from "./bulk-edit.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const variant = { id: "red", title: "Red", sku: "S-1", inventoryTracked: true, requiresShipping: true, weightGrams: null, costMinor: null, barcode: null, version: 2, priceMinor: "105", compareAtMinor: "250", currency: "CAD", taxable: true, hsCode: "1234" };
const products: BulkProduct[] = [
  { id: "shirt", title: "Shirt", handle: "shirt", seoTitle: null, seoDescription: null, categoryId: null, tags: [], version: 3, status: "active",
    variants: [variant, { ...variant, id: "blue", title: "Blue", version: 7, currency: "JPY" }] },
  { id: "hat", title: "Hat", handle: "hat", version: 8, status: "draft", variants: [] },
];
const rows = gridRows(products);

describe("bulk product editor", () => {
  it("renders one pinned Product title column with thumbnails, status choices, currency labels and left-aligned prices with symbols", () => {
    const html = renderToStaticMarkup(createElement(BulkEditor, { products }));
    expect(html.match(/data-field="title"/g)).toHaveLength(2);
    expect(html.match(/data-field="priceMinor"/g)).toHaveLength(2);
    expect(html).toContain("Columns (5 of 18)");
    expect(html).toContain("Price · Shirt · Blue · JPY");
    expect(html).toContain(">Active</span>");
    expect(html).toContain(">Draft</span>");
    expect(html).toContain("text-left tabular-nums");
    expect(html).toContain(">$</span>");
    expect(html).toContain(">¥</span>");
    expect(html).not.toContain("Unsaved changes");
    expect(html).not.toContain("<fieldset");
    expect(html).toContain("min-w-0 max-w-full overflow-x-auto");
    // Only one Product title header (pinned first column), never duplicated.
    expect(html.match(/>Product</g)).toHaveLength(1);

    const singleCurrency: BulkProduct[] = [
      {
        ...products[0]!,
        imageUrl: "https://cdn.example.test/shirt.jpg",
        variants: [{ ...variant, currency: "USD" }],
      },
    ];
    const singleHtml = renderToStaticMarkup(createElement(BulkEditor, { products: singleCurrency }));
    expect(singleHtml).toContain('src="https://cdn.example.test/shirt.jpg"');
    expect(singleHtml).toContain("Price · Shirt · Red · USD");
  });

  it("defaults to the product, status, price, SKU, category and tags with all other columns hidden by default", () => {
    const defaultVisible = columns.filter((col) => !DEFAULT_HIDDEN_COLUMNS.includes(col));
    expect(defaultVisible).toEqual(["title", "status", "priceMinor", "sku", "categoryId", "tags"]);
    expect(DEFAULT_HIDDEN_COLUMNS).toHaveLength(columns.length - 6);
  });

  it("renders human-readable taxonomy category labels while preserving valid categoryId edits", () => {
    const categorized: BulkProduct[] = [
      {
        ...products[0]!,
        categoryId: "me-1-1",
        categoryName: "Children's Books",
        categoryFullName: "Media > Books > Children's Books",
      },
    ];
    const categories = [
      { id: "me-1", name: "Books" },
      { id: "me-1-1", name: "Children's Books" },
    ];
    expect(categoryOptionsForBulk(categorized, categories)).toEqual([
      { id: "me-1", name: "Books" },
      { id: "me-1-1", name: "Children's Books" },
    ]);
    const html = renderToStaticMarkup(createElement(BulkEditor, { products: categorized, categories }));
    expect(html).toContain('data-value="me-1-1"');
    expect(html).toContain("Children&#x27;s Books");
    expect(html).toContain('title="Media &gt; Books &gt; Children&#x27;s Books"');
    expect(html).toContain('aria-label="Clear category for Shirt"');

    const catRows = gridRows(categorized);
    expect(prepareBatch(catRows, { 0: { categoryId: "me-1" } }).body).toEqual({
      rows: [{ productId: "shirt", expectedProductVersion: 3, categoryId: "me-1" }],
    });
    expect(prepareBatch(catRows, { 0: { categoryId: "" } }).body).toEqual({
      rows: [{ productId: "shirt", expectedProductVersion: 3, categoryId: null }],
    });
  });

  it("groups multi-variant rows with indented sibling labels and collapse/expand controls", () => {
    const html = renderToStaticMarkup(createElement(BulkEditor, { products }));
    expect(html).toContain('aria-label="Collapse 2 variants for Shirt"');
    expect(html).toContain('aria-expanded="true"');
    // Pinned row header embeds the editable product title input on first variant rows and shows only the variant subtitle on siblings.
    const rowHeaderMatches = [...html.matchAll(/<th scope="row"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1]!);
    expect(rowHeaderMatches).toHaveLength(3);
    expect(rowHeaderMatches[0]).toContain('data-field="title"');
    expect(rowHeaderMatches[0]).toContain('value="Shirt"');
    expect(rowHeaderMatches[0]).toContain("Red · CAD");
    expect(rowHeaderMatches[1]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()).toBe("Blue · JPY");
    expect(rowHeaderMatches[2]).toContain('data-field="title"');
    expect(rowHeaderMatches[2]).toContain('value="Hat"');

    // Verify collapse/expand helpers and collapsed rendering hide sibling variant rows and show variant count badge.
    const collapsed = toggleCollapsedProduct(new Set(), "shirt");
    expect(visibleGridRows(rows, collapsed).map((r) => r.index)).toEqual([0, 2]);
    expect(visibleGridRows(rows, toggleCollapsedProduct(collapsed, "shirt")).map((r) => r.index)).toEqual([0, 1, 2]);

    const collapsedHtml = renderToStaticMarkup(createElement(BulkEditor, { products, initialCollapsed: ["shirt"] }));
    const collapsedMatches = [...collapsedHtml.matchAll(/<th scope="row"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1]!);
    expect(collapsedMatches).toHaveLength(2);
    expect(collapsedMatches[0]).toContain('value="Shirt"');
    expect(collapsedMatches[0]).toContain("2 variants");
    expect(collapsedMatches[0]).toContain("Red · CAD");
    expect(collapsedMatches[1]).toContain('value="Hat"');
    expect(collapsedHtml).toContain('data-testid="variant-count-shirt"');
    expect(collapsedHtml).toContain('aria-label="Expand 2 variants for Shirt"');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain("Blue · JPY");
  });

  it("groups sibling variants, preserves versions, and excludes unchanged cells and products", () => {
    expect(rows.map((row) => row.values.priceMinor)).toEqual(["1.05", "105", undefined]);
    const result = prepareBatch(rows, {
      0: { title: "Shirt", tags: "cotton, new", sku: "S-1", priceMinor: "1.15", compareAtPriceMinor: "" },
      1: { taxable: "No", weight: "0", priceMinor: "0", hsCode: "" },
      2: { title: "Hat" },
    });
    expect(result).toEqual({
      cells: 7, changedRows: 2, error: null,
      body: { rows: [{ productId: "shirt", expectedProductVersion: 3, tags: ["cotton", "new"], variants: [
        { variantId: "red", expectedVersion: 2, priceMinor: 115, compareAtPriceMinor: null },
        { variantId: "blue", expectedVersion: 7, taxable: false, weight: 0, weightUnit: "g", priceMinor: 0, hsCode: null },
      ] }] },
    });
  });

  it("can change a product without writing any variant", () => {
    expect(prepareBatch(rows, { 2: { title: "Cap" } }).body?.rows).toEqual([{ productId: "hat", expectedProductVersion: 8, title: "Cap" }]);
  });

  it.each([
    { priceMinor: "-1" }, { priceMinor: "0.001" }, { priceMinor: "1e3" }, { priceMinor: "" },
    { compareAtPriceMinor: "90071992547409.92" }, { weight: "1.5" }, { hsCode: "abc" },
    { title: " " }, { tags: "x".repeat(256) },
  ])("blocks the full batch for an invalid cell %o", (changes) => {
    const result = prepareBatch(rows, { 0: changes, 2: { title: "Cap" } });
    expect(result.error).toBeTruthy();
    expect(result.body).toBeNull();
  });

  it("rejects fractional yen", () => {
    expect(prepareBatch(rows, { 1: { priceMinor: "2.75" } }).body).toBeNull();
  });

  it("fills across a selected column range while skipping blank sibling-product cells", () => {
    const filledPrices = applyFillRange(rows, {}, "priceMinor", 0, 2, "19.99");
    expect(filledPrices).toEqual({ 0: { priceMinor: "19.99" }, 1: { priceMinor: "19.99" } });
    const filledTitles = applyFillRange(rows, {}, "title", 2, 0, "Updated");
    expect(filledTitles).toEqual({ 0: { title: "Updated" }, 2: { title: "Updated" } });
    expect(selectionBounds({ field: "priceMinor", anchorRow: 2, focusRow: 0 })).toEqual({ field: "priceMinor", start: 0, end: 2 });
  });

  it("supports extra product and variant columns (unlisted, category, SEO, barcode, cost, track quantity, requires shipping)", () => {
    const result = prepareBatch(rows, {
      0: {
        status: "unlisted",
        categoryId: "gid://shopify/TaxonomyCategory/aa-1",
        seoTitle: "Organic Shirt",
        seoDescription: "Soft cotton tee",
        barcode: "012345678905",
        costMinor: "4.50",
        inventoryTracked: "No",
        requiresShipping: "No",
      },
    });
    expect(result.error).toBeNull();
    expect(result.body).toEqual({
      rows: [{
        productId: "shirt",
        expectedProductVersion: 3,
        status: "unlisted",
        categoryId: "gid://shopify/TaxonomyCategory/aa-1",
        seoTitle: "Organic Shirt",
        seoDescription: "Soft cotton tee",
        variants: [{
          variantId: "red",
          expectedVersion: 2,
          barcode: "012345678905",
          costMinor: 450,
          inventoryTracked: false,
          requiresShipping: false,
        }],
      }],
    });
  });

  it("pastes multi-row tab-delimited spreadsheet blocks across visible columns", () => {
    const { edits, applied } = applyPasteGrid(rows, {}, ["sku", "priceMinor"], 0, "sku", "NEW-1\t12.50\nNEW-2\t250\nIGNORED\t99\n");
    expect(applied).toBe(4);
    expect(edits).toEqual({
      0: { sku: "NEW-1", priceMinor: "12.50" },
      1: { sku: "NEW-2", priceMinor: "250" },
    });
    const single = applyPasteGrid(rows, {}, ["sku", "priceMinor"], 0, "sku", "SINGLE-ONLY");
    expect(single.applied).toBe(0);
    expect(COLUMN_GROUPS.flatMap((g) => g.fields)).toHaveLength(columns.length);
  });
});

it("keeps omitted tracking and shipping fields unknown even on paste", () => {
  const partial = { ...variant };
  Reflect.deleteProperty(partial, "inventoryTracked");
  Reflect.deleteProperty(partial, "requiresShipping");
  const grid = gridRows([{ ...products[0]!, variants: [partial] }]);
  expect(grid[0]!.values.inventoryTracked).toBeUndefined();
  expect(prepareBatch(grid, { 0: { inventoryTracked: "No", requiresShipping: "No", sku: "ABC" } }).body?.rows[0]?.variants)
    .toEqual([{ variantId: "red", expectedVersion: 2, sku: "ABC" }]);
});
