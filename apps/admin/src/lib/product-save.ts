import { variantGridRowToPayload, type GridVariantRow, type OptionDef } from "./variant-grid.ts";

export type AdminApiResult<T> = {
  ok: boolean;
  status: number;
  data: T | null;
  pending: { requestId: string; reason: string; level?: number | undefined } | null;
  error: string | null;
};

export type AdminApiCaller = <T>(
  path: string,
  init: { method: "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown },
) => Promise<AdminApiResult<T>>;

export type PersistProductEditInput = {
  productId: string;
  version: number;
  payload: Record<string, unknown>;
  currency: string;
  options: OptionDef[];
  savedOptions: OptionDef[];
  rows: GridVariantRow[];
  savedRows: GridVariantRow[];
  collectionIds: string[];
  savedCollectionIds: string[];
  collectionVersions: Record<string, number>;
};

export type PersistProductEditOutcome = {
  ok: boolean;
  version: number;
  rows: GridVariantRow[];
  savedRows: GridVariantRow[];
  savedOptions: OptionDef[];
  savedCollectionIds: string[];
  collectionVersions: Record<string, number>;
  productSaved: boolean;
  conflict: boolean;
  pendingRequestId?: string | undefined;
  error?: string | undefined;
};

/**
 * Coordinates an edit-mode product save across product fields, options/variants/stock, and collections.
 * Preserves every newly returned version immediately after each successful write, even if a later step fails.
 */
export async function persistProductEdit(
  api: AdminApiCaller,
  input: PersistProductEditInput,
): Promise<PersistProductEditOutcome> {
  const collectionVersions = { ...input.collectionVersions };
  let savedCollectionIds = [...input.savedCollectionIds];
  let nextVersion = input.version;
  let nextRows = input.rows;
  let nextSavedRows = input.savedRows;
  let nextSavedOptions = input.savedOptions;
  let productSaved = false;

  const snapshot = (patch: Partial<PersistProductEditOutcome>): PersistProductEditOutcome => ({
    ok: false,
    version: nextVersion,
    rows: nextRows,
    savedRows: nextSavedRows,
    savedOptions: nextSavedOptions,
    savedCollectionIds,
    collectionVersions,
    productSaved,
    conflict: false,
    ...patch,
  });

  const res = await api<{ id: string; version: number }>(`/products/${input.productId}`, {
    method: "PATCH",
    body: { ...input.payload, expectedVersion: input.version },
  });
  if (res.pending) return snapshot({ pendingRequestId: res.pending.requestId });
  if (res.status === 409) return snapshot({ conflict: true });
  if (!res.ok || !res.data) return snapshot({ error: res.error ?? "Could not save the product." });

  nextVersion = res.data.version;
  productSaved = true;

  const variantsChanged =
    JSON.stringify(input.rows) !== JSON.stringify(input.savedRows) ||
    JSON.stringify(input.options) !== JSON.stringify(input.savedOptions);

  if (variantsChanged && input.rows.length > 0) {
    for (const row of input.rows) {
      const bad = [
        ["Price", row.price],
        ["Compare-at price", row.compareAt],
        ["Cost per item", row.cost],
      ].find(([, v]) => v !== "" && !(Number.isFinite(Number(v)) && Number(v) >= 0));
      if (bad) return snapshot({ error: `${bad[0]} for ${row.title} must be an amount of 0 or more.` });
      if (row.weight !== "" && !(Number.isInteger(Number(row.weight)) && Number(row.weight) >= 0)) {
        return snapshot({ error: `Shipping weight for ${row.title} must be a whole number of grams.` });
      }
      if (row.locationLevels && row.locationLevels.length > 0) {
        for (const loc of row.locationLevels) {
          if (loc.onHand !== "" && !(Number.isInteger(Number(loc.onHand)) && Number(loc.onHand) >= 0)) {
            return snapshot({ error: `Quantity at ${loc.locationName} for ${row.title} must be a whole number of 0 or more.` });
          }
        }
      } else if (row.onHand !== "" && !(Number.isInteger(Number(row.onHand)) && Number(row.onHand) >= 0)) {
        return snapshot({ error: `Quantity for ${row.title} must be a whole number of 0 or more.` });
      }
    }

    const activeOptions = input.options
      .map((o) => ({ name: o.name.trim(), values: o.values.map((v) => v.trim()).filter(Boolean) }))
      .filter((o) => o.name && o.values.length > 0);

    const payloadOptions =
      activeOptions.length > 0
        ? activeOptions
        : [{ name: "Title", values: [input.rows[0]?.title || "Default Title"] }];

    const payloadVariants = input.rows.map((row) => variantGridRowToPayload(row, input.currency, activeOptions.length > 0));

    const optRes = await api<{ version: number; variants: { id: string; title: string; version: number }[] }>(
      `/products/${input.productId}/options`,
      {
        method: "PUT",
        body: { expectedVersion: nextVersion, options: payloadOptions, variants: payloadVariants },
      },
    );
    if (optRes.pending) return snapshot({ pendingRequestId: optRes.pending.requestId });
    if (optRes.status === 409) {
      const msg = optRes.error ?? "";
      if (/cannot remove a variant|cannot set .* on hand/i.test(msg)) {
        return snapshot({ error: msg });
      }
      return snapshot({ conflict: true });
    }
    if (!optRes.ok || !optRes.data) {
      return snapshot({ error: optRes.error ?? "Could not save variants." });
    }

    const byId = new Map(optRes.data.variants.map((v) => [v.id, v]));
    const byTitle = new Map(optRes.data.variants.map((v) => [v.title.toLowerCase(), v]));
    nextRows = input.rows.map((row, idx) => {
      const returned =
        (row.id ? byId.get(row.id) : undefined) ??
        byTitle.get(row.title.toLowerCase()) ??
        optRes.data!.variants[idx];
      const syncedLevels = row.locationLevels?.map((l) => ({ ...l, savedOnHand: l.onHand }));
      const base = syncedLevels ? { ...row, locationLevels: syncedLevels } : row;
      return returned ? { ...base, id: returned.id, version: returned.version } : base;
    });
    nextSavedRows = nextRows;
    nextSavedOptions = input.options;
    nextVersion = optRes.data.version;
  }

  const added = input.collectionIds.filter((id) => !savedCollectionIds.includes(id));
  const removed = savedCollectionIds.filter((id) => !input.collectionIds.includes(id));

  for (const colId of added) {
    const colRes = await api<{ version?: number }>(
      `/collections/${colId}/products/${input.productId}?expectedVersion=${collectionVersions[colId] ?? 1}`,
      { method: "PUT" },
    );
    if (colRes.ok) {
      if (typeof colRes.data?.version === "number") collectionVersions[colId] = colRes.data.version;
      savedCollectionIds = [...savedCollectionIds, colId];
    } else if (colRes.status === 409) {
      return snapshot({ error: colRes.error ?? "A collection changed since you opened this product. Reload and try again." });
    } else if (!colRes.pending) {
      return snapshot({ error: colRes.error ?? "Could not update product collections." });
    }
  }

  for (const colId of removed) {
    const colRes = await api<{ version?: number }>(
      `/collections/${colId}/products/${input.productId}?expectedVersion=${collectionVersions[colId] ?? 1}`,
      { method: "DELETE" },
    );
    if (colRes.ok) {
      if (typeof colRes.data?.version === "number") collectionVersions[colId] = colRes.data.version;
      savedCollectionIds = savedCollectionIds.filter((id) => id !== colId);
    } else if (colRes.status === 409) {
      return snapshot({ error: colRes.error ?? "A collection changed since you opened this product. Reload and try again." });
    } else if (!colRes.pending) {
      return snapshot({ error: colRes.error ?? "Could not update product collections." });
    }
  }

  return snapshot({ ok: true });
}
