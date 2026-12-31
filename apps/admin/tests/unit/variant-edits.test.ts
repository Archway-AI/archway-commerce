import { expect, it, vi } from "vitest";
import { persistProductEdit, removedVariantCount, type AdminApiCaller } from "../../src/lib/product-save.ts";
import { generateVariantGrid, variantDetailToGridRow } from "../../src/lib/variant-grid.ts";

const variants = ["Small", "Large"].map((title, index) => ({
  id: title, title, version: index + 3, priceMinor: "900", sku: title, barcode: null,
  selectedOptions: [{ name: "Size", value: title }],
}));
const savedRows = variants.map(v => variantDetailToGridRow(v, "USD"));
const options = [{ id: "size", name: "Size", values: ["Small", "Large"] }];
const input = {
  productId: "tee", version: 1, payload: {}, currency: "USD", options, savedOptions: options,
  savedRows, rows: savedRows.map(row => row.id === "Large" ? { ...row, price: "14" } : row),
  collectionIds: [], savedCollectionIds: [], collectionVersions: {},
};
const ok = (data: unknown) => ({ ok: true, status: 200, data, pending: null, error: null });

it("keeps Small at 15.00 when another editor saves Large", async () => {
  const prices = new Map([["Small", 1500], ["Large", 900]]);
  const api = vi.fn(async (path: string, { body }: { body: { priceMinor: number; variants?: { id: string; priceMinor: number }[] } }) => {
    if (body.variants) for (const v of body.variants) prices.set(v.id, v.priceMinor);
    else prices.set(path.split("/").pop()!, body.priceMinor);
    return ok({ version: 5, variants });
  });
  expect((await persistProductEdit(api as AdminApiCaller, input)).ok).toBe(true);
  expect([...prices.values()]).toEqual([1500, 1400]);
  expect(api.mock.calls).toEqual([["/variants/Large", { method: "PATCH", body: { expectedVersion: 4, priceMinor: 1400 } }]]);
});

it("stops an options replacement and names both prices when Small changed", async () => {
  const api = vi.fn(async () => ok({ version: 2, variants }));
  const readProduct = async () => ({ id: "tee", title: "Tee", version: 1, variants: [{ ...variants[0]!, priceMinor: "1500" }, variants[1]!] });
  const edit = { ...input, readProduct, options: [{ ...options[0]!, name: "Fit" }] };
  const result = await persistProductEdit(api as AdminApiCaller, edit);
  expect(api).not.toHaveBeenCalled();
  expect(result.error).toMatch(/Small.*9\.00.*15\.00/);
});

it("keeps failed text and retries only the unfinished variant", async () => {
  const api = vi.fn().mockResolvedValueOnce(ok({ version: 6 }))
    .mockResolvedValueOnce({ ok: false, status: 422, error: "Invalid" }).mockResolvedValueOnce(ok({ version: 7 }));
  const rows = input.rows.map(row => ({ ...row, sku: "  new-" + row.id }));
  const first = await persistProductEdit(api, { ...input, rows });
  expect(first.part).toContain("Large");
  expect(first.rows[1]?.sku).toBe("  new-Large");
  expect(first.savedRows[0]?.version).toBe(6);
  const retry = await persistProductEdit(api, { ...input, rows: first.rows, savedRows: first.savedRows });
  expect(retry.ok).toBe(true);
  expect(api.mock.calls.map(([path]) => path)).toEqual(["/variants/Small", "/variants/Large", "/variants/Large"]);
});

it("checks the latest SKU before a replacement and fails closed on read errors", async () => {
  const api = vi.fn();
  const edit = { ...input, options: [{ ...options[0]!, name: "Fit" }],
    rows: input.rows.map(row => ({ ...row, sku: "draft" })) };
  const changed = await persistProductEdit(api, { ...edit, readProduct: async () => ({
    version: 1, variants: [{ ...variants[0]!, sku: "current" }, variants[1]!],
  }) });
  expect(changed.error).toContain("Small SKU changed from Small to current");
  const failed = await persistProductEdit(api, { ...edit, readProduct: async () => { throw new Error(); } });
  expect(failed.ok).toBe(false);
  expect(api).not.toHaveBeenCalled();
});

it("reads immediately before sending the complete options grid", async () => {
  const calls: string[] = [];
  const api = vi.fn(async (path: string) => {
    calls.push(path);
    return ok({ version: 2, variants });
  });
  const result = await persistProductEdit(api as AdminApiCaller, {
    ...input, options: [{ ...options[0]!, name: "Fit" }],
    rows: input.rows.map(row => ({ ...row, selectedOptions: [{ name: "Fit", value: row.title }] })),
    readProduct: async () => { calls.push("read"); return { version: 1, variants }; },
  });
  expect(result.ok).toBe(true);
  expect(calls).toEqual(["read", "/products/tee/options"]);
  expect(api).toHaveBeenCalledWith("/products/tee/options", { method: "PUT", body: {
    expectedVersion: 1, options: [{ name: "Fit", values: ["Small", "Large"] }],
    variants: [
      { id: "Small", options: [{ name: "Fit", value: "Small" }], priceMinor: 900 },
      { id: "Large", options: [{ name: "Fit", value: "Large" }], priceMinor: 1400 },
    ],
  } });
});

it("advances the variant version across price and stock and retries only the refused location", async () => {
  const levels = ["A", "B"].map(locationId => ({
    locationId, locationName: locationId, isDefault: locationId === "A",
    onHand: 1, available: 1, reserved: 0, committed: 0, unavailable: 0,
  }));
  const saved = variantDetailToGridRow({ ...variants[0]!, inventoryTracked: true, inventoryLevels: levels }, "USD");
  const edited = { ...saved, price: "13", locationLevels: saved.locationLevels!.map(l => ({ ...l, onHand: "5" })) };
  const api = vi.fn().mockResolvedValueOnce(ok({ version: 4 })).mockResolvedValueOnce(ok({ version: 5 }))
    .mockResolvedValueOnce({ ok: false, status: 422, error: "Refused" }).mockResolvedValueOnce(ok({ version: 6 }));
  const failed = await persistProductEdit(api, { ...input, rows: [edited], savedRows: [saved] });
  expect(failed.part).toBe("Stock for Small at B");
  const result = await persistProductEdit(api, { ...input, rows: failed.rows, savedRows: failed.savedRows });
  expect(result.ok).toBe(true);
  expect(api.mock.calls.map(([, init]) => init.body)).toEqual([
    { expectedVersion: 3, priceMinor: 1300 },
    { expectedVersion: 4, reason: "correction", locationId: "A", onHand: 5 },
    { expectedVersion: 5, reason: "correction", locationId: "B", onHand: 5 },
    { expectedVersion: 5, reason: "correction", locationId: "B", onHand: 5 },
  ]);
});

it("counts both original rows lost when removing one of two options", () => {
  const original = variants.map(v => variantDetailToGridRow({
    ...v, title: v.title + " / Red", selectedOptions: [...v.selectedOptions, { name: "Color", value: "Red" }],
  }, "USD"));
  const replacement = generateVariantGrid(options, original);
  expect(removedVariantCount(original, replacement)).toBe(2);
  expect(removedVariantCount(savedRows, [{ ...savedRows[0]!, title: "Default Title" }])).toBe(1);
});

it("does not write hidden stock when tracking is switched off", async () => {
  const api = vi.fn().mockResolvedValue(ok({ version: 4 }));
  const saved = variantDetailToGridRow({ ...variants[0]!, inventoryTracked: true, onHand: 4 }, "USD");
  await persistProductEdit(api, { ...input, savedRows: [saved], rows: [{ ...saved, tracked: false, onHand: "8" }] });
  expect(api.mock.calls).toEqual([["/variants/Small", { method: "PATCH", body: { expectedVersion: 3, inventoryTracked: false } }]]);
});

it.each([
  ["price", "", "USD", "Enter a price. Use 0 for a free product."],
  ["price", "12.5", "JPY", "JPY"],
  ["price", "9.999", "USD", "USD"],
  ["compareAt", "12.5", "JPY", "JPY"],
  ["cost", "9.999", "USD", "USD"],
])("blocks %s %s in %s before any write", async (field, value, currency, message) => {
  const api = vi.fn(async () => ok({ version: 5 }));
  const rows = input.rows.map(row => ({ ...row, unknown: [], price: "9", ...(row.id === "Large" ? { [field]: value } : {}) }));
  const result = await persistProductEdit(api as AdminApiCaller, { ...input, rows, currency, payload: { title: "Changed" } });
  expect(result.error).toContain("Large");
  expect(result.error).toContain(message);
  expect(api).not.toHaveBeenCalled();
});

it("clears optional amounts while keeping an explicit free price", async () => {
  const saved = variantDetailToGridRow({ ...variants[1]!, compareAtMinor: "1200", costMinor: "400" }, "USD");
  const api = vi.fn(async () => ok({ version: 5 }));
  const result = await persistProductEdit(api as AdminApiCaller, {
    ...input, savedRows: [saved], rows: [{ ...saved, price: "0", compareAt: "", cost: "" }],
  });
  expect(result.ok).toBe(true);
  expect(api.mock.calls).toEqual([["/variants/Large", { method: "PATCH", body: {
    expectedVersion: 4, priceMinor: 0, compareAtMinor: null, costMinor: null,
  } }]]);
});
