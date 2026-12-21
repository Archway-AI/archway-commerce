import { describe, expect, it } from "vitest";
import type { VariantDetail } from "../../src/lib/engine-types.ts";
import {
  applyBulkVariantEditToRows,
  filterVariantRows,
  generateVariantGrid,
  groupVariantRows,
  variantDetailToGridRow,
  variantGridRowToPayload,
  type GridVariantRow,
} from "../../src/lib/variant-grid.ts";

describe("generateVariantGrid", () => {
  it("computes the Cartesian product of options and preserves matching existing rows", () => {
    const existing: GridVariantRow[] = [
      {
        id: "var-1",
        key: "size=s|color=black",
        title: "S / Black",
        selectedOptions: [{ name: "Size", value: "S" }, { name: "Color", value: "Black" }],
        sku: "TEE-S-BLK",
        price: "28.00",
        compareAt: "35.00",
        cost: "10.00",
        weight: "200",
        sellWhenOut: false,
        held: 0,
        available: 0,
        onHand: "12",
        tracked: true, barcode: "", qty: {},
        version: 2,
      },
    ];
    const grid = generateVariantGrid(
      [
        { id: "o1", name: "Size", values: ["S", "M"] },
        { id: "o2", name: "Color", values: ["Black", "Cream"] },
      ],
      existing,
    );
    expect(grid.map((r) => r.title)).toEqual(["S / Black", "S / Cream", "M / Black", "M / Cream"]);
    expect(grid[0]!.id).toBe("var-1");
    expect(grid[0]!.sku).toBe("TEE-S-BLK");
    expect(grid[0]!.onHand).toBe("12");
    expect(grid[1]!.id).toBe("");
    expect(grid[1]!.price).toBe("28.00");
  });

  it("reuses a single Default Title variant when adding options for the first time", () => {
    const existing: GridVariantRow[] = [
      {
        id: "var-default",
        key: "title=default title",
        title: "Default Title",
        selectedOptions: [{ name: "Title", value: "Default Title" }],
        sku: "MUG-1",
        price: "19.00",
        compareAt: "",
        cost: "",
        weight: "",
        sellWhenOut: false,
        held: 0,
        available: 0,
        onHand: "5",
        tracked: true, barcode: "", qty: {},
        version: 1,
      },
    ];
    const grid = generateVariantGrid([{ id: "o1", name: "Size", values: ["Regular", "Large"] }], existing);
    expect(grid).toHaveLength(2);
    expect(grid[0]!.id).toBe("var-default");
    expect(grid[0]!.title).toBe("Regular");
    expect(grid[0]!.sku).toBe("MUG-1");
    expect(grid[1]!.id).toBe("");
    expect(grid[1]!.title).toBe("Large");
  });
});

describe("Available is what is left to sell, not what is on hand", () => {
  const detail = { id: "v1", title: "Large", sku: "T-L", priceMinor: "2500", onHand: 10, committed: 3, reserved: 1, available: 6, selectedOptions: [], version: 1 } as unknown as VariantDetail;

  it("reads what orders committed and checkouts hold from the variant, and takes it off the on-hand count in the row", () => {
    const row = variantDetailToGridRow(detail, "USD");
    expect([row.onHand, row.held]).toEqual(["10", 4]);
    expect(row.available).toBe(6);
  });

  it("sends on hand, never available, so saving without a change leaves the stock count alone", () => {
    const row = variantDetailToGridRow(detail, "USD");
    expect(variantGridRowToPayload(row, "USD", false).onHand).toBe(10);
  });
});

describe("2D Color x Size generation, grouping, filtering, bulk edits, and mediaId", () => {
  const twoD = generateVariantGrid(
    [
      { id: "o1", name: "Color", values: ["Black", "Cream"] },
      { id: "o2", name: "Size", values: ["S", "M"] },
    ],
    [
      {
        id: "v-blk",
        key: "color=black",
        title: "Black",
        selectedOptions: [{ name: "Color", value: "Black" }],
        sku: "TEE-BLK",
        price: "30.00",
        compareAt: "",
        cost: "",
        weight: "",
        sellWhenOut: false,
        held: 0,
        available: 10,
        onHand: "10",
        tracked: true,
        barcode: "",
        mediaId: "m-blk",
        qty: {},
        version: 2,
      },
      {
        id: "v-crm",
        key: "color=cream",
        title: "Cream",
        selectedOptions: [{ name: "Color", value: "Cream" }],
        sku: "TEE-CRM",
        price: "32.00",
        compareAt: "",
        cost: "",
        weight: "",
        sellWhenOut: false,
        held: 0,
        available: 7,
        onHand: "7",
        tracked: true,
        barcode: "",
        mediaId: "m-crm",
        qty: {},
        version: 1,
      },
    ],
  );

  it("preserves existing 1D variant ids and mediaId when expanding to 2D Color x Size", () => {
    expect(twoD.map((r) => r.title)).toEqual(["Black / S", "Black / M", "Cream / S", "Cream / M"]);
    expect(twoD[0]!.id).toBe("v-blk");
    expect(twoD[0]!.mediaId).toBe("m-blk");
    expect(twoD[0]!.sku).toBe("TEE-BLK");
    expect(twoD[2]!.id).toBe("v-crm");
    expect(twoD[2]!.mediaId).toBe("m-crm");
    expect(twoD[2]!.price).toBe("32.00");
  });

  it("filters by option values and text query", () => {
    const blackOnly = filterVariantRows(twoD, { optionValues: { Color: "Black" } });
    expect(blackOnly.map((r) => r.title)).toEqual(["Black / S", "Black / M"]);

    const creamMedium = filterVariantRows(twoD, { optionValues: { Color: "Cream", Size: "M" } });
    expect(creamMedium.map((r) => r.title)).toEqual(["Cream / M"]);

    const bySku = filterVariantRows(twoD, { query: "tee-blk" });
    expect(bySku.map((r) => r.title)).toEqual(["Black / S"]);
  });

  it("groups variants by an option dimension preserving order", () => {
    const byColor = groupVariantRows(twoD, "Color");
    expect(byColor.map((g) => [g.groupValue, g.rows.map((r) => r.title)])).toEqual([
      ["Black", ["Black / S", "Black / M"]],
      ["Cream", ["Cream / S", "Cream / M"]],
    ]);
    const bySize = groupVariantRows(twoD, "Size");
    expect(bySize.map((g) => [g.groupValue, g.rows.map((r) => r.title)])).toEqual([
      ["S", ["Black / S", "Cream / S"]],
      ["M", ["Black / M", "Cream / M"]],
    ]);
  });

  it("bulk price, SKU, and quantity edits update checked variants and preserve unrelated variants untouched", () => {
    const checked = new Set([twoD[0]!.key, twoD[1]!.key]);
    const afterPrice = applyBulkVariantEditToRows(twoD, checked, { field: "price", value: "44.00" });
    expect(afterPrice[0]!.price).toBe("44.00");
    expect(afterPrice[1]!.price).toBe("44.00");
    expect(afterPrice[2]).toBe(twoD[2]);
    expect(afterPrice[3]).toBe(twoD[3]);

    const afterSku = applyBulkVariantEditToRows(afterPrice, checked, { field: "sku", value: "BLK-" });
    expect(afterSku[0]!.sku).toBe("BLK-1");
    expect(afterSku[1]!.sku).toBe("BLK-2");
    expect(afterSku[2]).toBe(twoD[2]);

    const afterQty = applyBulkVariantEditToRows(afterSku, checked, { field: "onHand", value: "25" });
    expect(afterQty[0]!.onHand).toBe("25");
    expect(afterQty[1]!.onHand).toBe("25");
    expect(afterQty[2]!.onHand).toBe("7");
    expect(afterQty[2]).toBe(twoD[2]);
  });

  it("hydrates and serializes mediaId on variants", () => {
    const detailWithMedia = {
      id: "v1",
      title: "Black / S",
      sku: "JK-1",
      priceMinor: "4500",
      onHand: 10,
      committed: 0,
      reserved: 0,
      available: 10,
      mediaId: "01900000-0000-7000-8000-000000000001",
      selectedOptions: [{ name: "Color", value: "Black" }, { name: "Size", value: "S" }],
      version: 1,
    } as unknown as VariantDetail;
    const row = variantDetailToGridRow(detailWithMedia, "USD");
    expect(row.mediaId).toBe("01900000-0000-7000-8000-000000000001");
    expect(variantGridRowToPayload(row, "USD", true).mediaId).toBe("01900000-0000-7000-8000-000000000001");
    expect(variantGridRowToPayload({ ...row, mediaId: null }, "USD", true).mediaId).toBeNull();
  });
});
