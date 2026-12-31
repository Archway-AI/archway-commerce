import { describe, expect, it } from "vitest";
import { persistProductEdit, type AdminApiCaller, type AdminApiResult } from "../../src/lib/product-save.ts";
import type { GridVariantRow } from "../../src/lib/variant-grid.ts";

function makeRow(overrides: Partial<GridVariantRow> = {}): GridVariantRow {
  return {
    id: "var-1",
    key: "title=default title",
    title: "Default Title",
    selectedOptions: [{ name: "Title", value: "Default Title" }],
    sku: "SKU-1",
    price: "25.00",
    compareAt: "",
    cost: "10.00",
    weight: "200",
    sellWhenOut: false,
    held: 0,
    available: 0,
    onHand: "10",
    tracked: true, barcode: "", qty: {},
    version: 1,
    ...overrides,
  };
}

describe("product editor consecutive inventory saves and version tracking", () => {
  it("allows two consecutive inventory saves without reload and keeps versions in sync", async () => {
    let productVersion = 1;
    let variantVersion = 1;
    const calls: { path: string; method: string; body: unknown }[] = [];

    const api: AdminApiCaller = async <T,>(path: string, init: { method: "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown }): Promise<AdminApiResult<T>> => {
      calls.push({ path, method: init.method, body: init.body });
      const body = (init.body ?? {}) as Record<string, unknown>;
      if (init.method === "PATCH" && path === "/products/prod-1") {
        if (body.expectedVersion !== productVersion) {
          return { ok: false, status: 409, data: null, pending: null, error: "version conflict" };
        }
        productVersion += 1;
        return { ok: true, status: 200, data: { id: "prod-1", version: productVersion } as T, pending: null, error: null };
      }
      if (init.method === "PUT" && path === "/variants/var-1/stock") {
        if (body.expectedVersion !== variantVersion) {
          return { ok: false, status: 409, data: null, pending: null, error: "version conflict" };
        }
        variantVersion += 1;
        return {
          ok: true,
          status: 200,
          data: { id: "var-1", version: variantVersion, onHand: body.onHand } as T,
          pending: null,
          error: null,
        };
      }
      return { ok: false, status: 500, data: null, pending: null, error: "unexpected call" };
    };

    const row0 = makeRow({ onHand: "10", version: 1 });
    const row1 = makeRow({ onHand: "15", version: 1 });

    // First inventory save
    const first = await persistProductEdit(api, {
      productId: "prod-1",
      version: 1,
      payload: { title: "Tee" },
      currency: "USD",
      options: [],
      savedOptions: [],
      rows: [row1],
      savedRows: [row0],
      collectionIds: [],
      savedCollectionIds: [],
      collectionVersions: {},
    });
    expect(first.ok).toBe(true);
    expect(first.conflict).toBe(false);
    expect(first.version).toBe(2);
    expect(first.rows[0]!.version).toBe(2);

    // Second inventory save without reloading the page
    const row2 = { ...first.rows[0]!, onHand: "22" };
    const second = await persistProductEdit(api, {
      productId: "prod-1",
      version: first.version,
      payload: { title: "Tee" },
      currency: "USD",
      options: [],
      savedOptions: first.savedOptions,
      rows: [row2],
      savedRows: first.savedRows,
      collectionIds: [],
      savedCollectionIds: [],
      collectionVersions: first.collectionVersions,
    });
    expect(second.ok).toBe(true);
    expect(second.conflict).toBe(false);
    expect(second.version).toBe(3);
    expect(second.rows[0]!.version).toBe(3);
  });

  it("retains the new product version when stock save returns a 409 committed-stock refusal so retry succeeds", async () => {
    let productVersion = 1;
    let variantVersion = 1;

    const api: AdminApiCaller = async <T,>(path: string, init: { method: "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown }): Promise<AdminApiResult<T>> => {
      const body = (init.body ?? {}) as Record<string, unknown>;
      if (init.method === "PATCH" && path === "/products/prod-1") {
        if (body.expectedVersion !== productVersion) {
          return { ok: false, status: 409, data: null, pending: null, error: "version conflict" };
        }
        productVersion += 1;
        return { ok: true, status: 200, data: { id: "prod-1", version: productVersion } as T, pending: null, error: null };
      }
      if (init.method === "PUT" && path === "/variants/var-1/stock") {
        if (body.expectedVersion !== variantVersion) {
          return { ok: false, status: 409, data: null, pending: null, error: "version conflict" };
        }
        if (Number(body.onHand) < 2) {
          return { ok: false, status: 409, data: null, pending: null, error: "Cannot set 0 on hand for Default Title: 2 committed" };
        }
        variantVersion += 1;
        return {
          ok: true,
          status: 200,
          data: { id: "var-1", version: variantVersion, onHand: body.onHand } as T,
          pending: null,
          error: null,
        };
      }
      return { ok: false, status: 500, data: null, pending: null, error: "unexpected" };
    };

    const row0 = makeRow({ onHand: "10", version: 1 });
    const badRow = makeRow({ onHand: "0", version: 1 });

    // First save: PATCH succeeds (v1 -> v2), PUT stock fails with 409 committed-stock error.
    const failed = await persistProductEdit(api, {
      productId: "prod-1",
      version: 1,
      payload: { title: "Tee" },
      currency: "USD",
      options: [],
      savedOptions: [],
      rows: [badRow],
      savedRows: [row0],
      collectionIds: [],
      savedCollectionIds: [],
      collectionVersions: {},
    });
    expect(failed.ok).toBe(false);
    expect(failed.conflict).toBe(false);
    expect(failed.version).toBe(2);
    expect(failed.error).toContain("Cannot set 0 on hand");

    // Retry with valid stock: must NOT hit a 409 version conflict!
    const fixedRow = { ...badRow, onHand: "5" };
    const retried = await persistProductEdit(api, {
      productId: "prod-1",
      version: failed.version,
      payload: { title: "Tee" },
      currency: "USD",
      options: [],
      savedOptions: failed.savedOptions,
      rows: [fixedRow],
      savedRows: failed.savedRows,
      collectionIds: [],
      savedCollectionIds: [],
      collectionVersions: failed.collectionVersions,
    });
    expect(retried.ok).toBe(true);
    expect(retried.conflict).toBe(false);
    expect(retried.version).toBe(3);
  });

  it("updates collection versions after adding a collection so removing it without reload does not 409", async () => {
    let productVersion = 1;
    let colVersion = 1;
    const api: AdminApiCaller = async <T,>(path: string, init: { method: "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown }): Promise<AdminApiResult<T>> => {
      if (init.method === "PATCH" && path === "/products/prod-1") {
        productVersion += 1;
        return { ok: true, status: 200, data: { id: "prod-1", version: productVersion } as T, pending: null, error: null };
      }
      if (path.startsWith("/collections/col-1/products/prod-1")) {
        const expected = Number(new URL(`http://x${path}`).searchParams.get("expectedVersion"));
        if (expected !== colVersion) {
          return { ok: false, status: 409, data: null, pending: null, error: "collection version conflict" };
        }
        colVersion += 1;
        return { ok: true, status: 200, data: { version: colVersion } as T, pending: null, error: null };
      }
      return { ok: false, status: 500, data: null, pending: null, error: "unexpected" };
    };

    const row = makeRow();
    const added = await persistProductEdit(api, {
      productId: "prod-1",
      version: 1,
      payload: { title: "Tee" },
      currency: "USD",
      options: [],
      savedOptions: [],
      rows: [row],
      savedRows: [row],
      collectionIds: ["col-1"],
      savedCollectionIds: [],
      collectionVersions: { "col-1": 1 },
    });
    expect(added.ok).toBe(true);
    expect(added.collectionVersions["col-1"]).toBe(2);

    const removed = await persistProductEdit(api, {
      productId: "prod-1",
      version: added.version,
      payload: { title: "Tee" },
      currency: "USD",
      options: [],
      savedOptions: [],
      rows: [row],
      savedRows: [row],
      collectionIds: [],
      savedCollectionIds: added.savedCollectionIds,
      collectionVersions: added.collectionVersions,
    });
    expect(removed.ok).toBe(true);
    expect(removed.collectionVersions["col-1"]).toBe(3);
  });
});

it("does not replay inventory after turning off tracking and then editing price", async () => {
  const writes: Record<string, unknown>[] = [];
  const api: AdminApiCaller = async <T,>(_path: string, { body }: { body?: unknown }) => {
    writes.push(body as Record<string, unknown>);
    const version = Number((body as { expectedVersion: number }).expectedVersion) + 1;
    return { ok: true, status: 200, pending: null, error: null, data: { id: "var-1", version } as T };
  };
  const input = {
    productId: "prod-1", version: 1, payload: {}, currency: "USD",
    options: [], savedOptions: [], rows: [makeRow({ tracked: false })], savedRows: [makeRow()],
    collectionIds: [], savedCollectionIds: [], collectionVersions: {},
  };
  const first = await persistProductEdit(api, input);
  expect(first.ok).toBe(true);
  expect(JSON.stringify(writes)).toContain('"inventoryTracked":false');
  writes.length = 0;
  const second = await persistProductEdit(api, {
    ...input, version: first.version, savedRows: first.savedRows,
    rows: [{ ...first.rows[0]!, price: "12" }],
  });
  expect(second.ok).toBe(true);
  expect(JSON.stringify(writes)).not.toMatch(/inventoryTracked|inventoryPolicy|barcode|onHand/);
  expect(writes).toEqual([{ expectedVersion: first.rows[0]!.version, priceMinor: 1200 }]);
});

it("keeps unknown inventory fields absent and the failed variant draft after a product write", async () => {
  const writes: unknown[] = [];
  const api: AdminApiCaller = async <T,>(path: string, { body }: { body?: unknown }) => {
    writes.push(body);
    return path.startsWith("/variants/")
      ? { ok: false, status: 422, data: null, pending: null, error: "Price unavailable" }
      : { ok: true, status: 200, pending: null, error: null, data: { version: 9 } as T };
  };
  const saved = makeRow({ tracked: undefined, sellWhenOut: undefined, unknown: ["barcode"] });
  const edited = { ...saved, price: "12" };
  const result = await persistProductEdit(api, {
    productId: "prod-1", version: 8, payload: { title: "Updated" }, currency: "USD",
    options: [], savedOptions: [], rows: [edited], savedRows: [saved],
    collectionIds: [], savedCollectionIds: [], collectionVersions: {},
  });
  expect(writes).toEqual([{ title: "Updated", expectedVersion: 8 }, {
    expectedVersion: saved.version, priceMinor: 1200,
  }]);
  expect(result).toMatchObject({
    ok: false, version: 9, part: "Variant Default Title", completed: ["Product"], rows: [edited], savedRows: [saved],
  });
});
