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
      if (init.method === "PUT" && path === "/products/prod-1/options") {
        if (body.expectedVersion !== productVersion) {
          return { ok: false, status: 409, data: null, pending: null, error: "version conflict" };
        }
        productVersion += 1;
        variantVersion += 1;
        return {
          ok: true,
          status: 200,
          data: { version: productVersion, variants: [{ id: "var-1", title: "Default Title", version: variantVersion }] } as T,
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
    expect(first.version).toBe(3);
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
    expect(second.version).toBe(5);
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
      if (init.method === "PUT" && path === "/products/prod-1/options") {
        if (body.expectedVersion !== productVersion) {
          return { ok: false, status: 409, data: null, pending: null, error: "version conflict" };
        }
        const variants = (body.variants ?? []) as { onHand?: number }[];
        if ((variants[0]?.onHand ?? 0) < 2) {
          return { ok: false, status: 409, data: null, pending: null, error: "Cannot set 0 on hand for Default Title: 2 committed" };
        }
        productVersion += 1;
        variantVersion += 1;
        return {
          ok: true,
          status: 200,
          data: { version: productVersion, variants: [{ id: "var-1", title: "Default Title", version: variantVersion }] } as T,
          pending: null,
          error: null,
        };
      }
      return { ok: false, status: 500, data: null, pending: null, error: "unexpected" };
    };

    const row0 = makeRow({ onHand: "10", version: 1 });
    const badRow = makeRow({ onHand: "0", version: 1 });

    // First save: PATCH succeeds (v1 -> v2), PUT options fails with 409 committed-stock error.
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
    expect(retried.version).toBe(4);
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
