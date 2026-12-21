import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BulkEditor } from "./bulk-editor.tsx";
import { gridRows, prepareBatch, type BulkProduct } from "./bulk-edit.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const variant = { id: "red", title: "Red", sku: "S-1", version: 2, priceMinor: "105", compareAtMinor: "250", currency: "CAD", taxable: true, hsCode: "1234" };
const products: BulkProduct[] = [
  { id: "shirt", title: "Shirt", handle: "shirt", version: 3, status: "active",
    variants: [variant, { ...variant, id: "blue", title: "Blue", version: 7, currency: "JPY" }] },
  { id: "hat", title: "Hat", handle: "hat", version: 8, status: "draft", variants: [] },
];
const rows = gridRows(products);

describe("bulk product editor", () => {
  it("renders one shared title per product, including products with no variants, and a price for each variant", () => {
    const html = renderToStaticMarkup(createElement(BulkEditor, { products }));
    expect(html.match(/data-field="title"/g)).toHaveLength(2);
    expect(html.match(/data-field="priceMinor"/g)).toHaveLength(2);
    expect(html).toContain("Price · Shirt · Blue · JPY");
    expect(html).not.toContain("Unsaved changes");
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
});
