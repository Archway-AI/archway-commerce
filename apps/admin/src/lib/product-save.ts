import { minorToInput } from "./format.ts";
import type { ProductDetail, VariantDetail } from "./engine-types.ts";
import { variantPriceProblem, setLocationOnHand, setOnHand, variantDetailToGridRow, variantGridRowToPayload, type GridVariantRow, type OptionDef, type VariantGridPayload } from "./variant-grid.ts";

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
  readProduct?: () => Promise<Pick<ProductDetail, "version" | "variants"> | null>;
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
  part: string;
  completed: string[];
  conflict: boolean;
  pendingRequestId?: string | undefined;
  error?: string | undefined;
};

// The options endpoint matches each current variant at most once, by id, title,
// or the lone default on the first row (including rows rebuilt without ids).
function matchRows(saved: GridVariantRow[], rows: GridVariantRow[]) {
  const ids = new Map(saved.map(r => [r.id, r]));
  const titles = new Map(saved.map(r => [r.title.toLowerCase(), r]));
  const matches = new Map<string, number>();
  rows.forEach((row, i) => {
    const match = ids.get(row.id) ?? titles.get(row.title.toLowerCase())
      ?? (i === 0 && saved.length === 1 && /^default/i.test(saved[0]!.title) ? saved[0] : undefined);
    if (match && !matches.has(match.id)) {
      matches.set(match.id, i);
    }
  });
  return matches;
}

export function removedVariants(saved: GridVariantRow[], rows: GridVariantRow[]) {
  const matches = matchRows(saved, rows);
  return saved.filter(row => !matches.has(row.id));
}

export function removedVariantCount(saved: GridVariantRow[], rows: GridVariantRow[]) {
  return saved.length - matchRows(saved, rows).size;
}

function checkReplacement(input: PersistProductEditInput, variants: VariantDetail[], payload: Partial<VariantGridPayload>[]) {
  const latest = new Map(variants.map(v => [v.id, variantDetailToGridRow(v, input.currency)]));
  const matches = matchRows(input.savedRows, input.rows);
  for (const saved of input.savedRows) {
    const current = latest.get(saved.id);
    if (!current) return `${saved.title} was removed since you opened this product.`;
    latest.delete(saved.id);
    const index = matches.get(saved.id);
    const sent = index === undefined ? undefined : payload[index];
    const before = variantGridRowToPayload(saved, input.currency, true);
    const now = variantGridRowToPayload(current, input.currency, true);
    const labels = {
      priceMinor: "price", compareAtMinor: "before price", costMinor: "cost", sku: "SKU",
      barcode: "barcode", inventoryTracked: "tracking", inventoryPolicy: "selling when out of stock",
      weightGrams: "weight (g)", mediaId: "photo", options: "options", onHand: "stock",
    };
    for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
      if (sent && !(key in sent)) continue;
      const show = (data: typeof before, row: GridVariantRow) => {
        const value = data[key];
        if (row.unknown?.includes(key) || value === undefined) return "unknown";
        if (value === null) return "empty";
        if (Array.isArray(value)) return value.map(o => o.name + " " + o.value).join(", ");
        if (typeof value === "boolean") return value ? "on" : "off";
        if (key === "inventoryPolicy") return value === "continue" ? "allowed" : "off";
        return key.endsWith("Minor") ? minorToInput(String(value), input.currency) : String(value);
      };
      if (JSON.stringify(before[key]) !== JSON.stringify(now[key]) ||
          !!saved.unknown?.includes(key) !== !!current.unknown?.includes(key)) {
        return `${saved.title} ${labels[key]} changed from ${show(before, saved)} to ${show(now, current)}.`;
      }
    }
    const levels = new Map(current.locationLevels?.map(l => [l.locationId, l]));
    for (const level of saved.locationLevels ?? []) {
      const fresh = levels.get(level.locationId);
      levels.delete(level.locationId);
      if (sent && !sent.locationStocks?.some(l => l.locationId === level.locationId)) continue;
      if (fresh?.onHand !== level.onHand) return `${saved.title} stock at ${level.locationName} changed from ${level.onHand} to ${fresh?.onHand ?? "unknown"}.`;
    }
    const added = levels.values().next().value;
    if (!sent && added) return `${saved.title} stock at ${added.locationName} changed from unknown to ${added.onHand}.`;
  }
  const added = latest.values().next().value;
  if (added) return `${added.title} was added since you opened this product.`;
  return null;
}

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
  let part = "Product";
  const completed: string[] = [];
  const write: AdminApiCaller = async (path, init) => {
    try {
      return await api(path, init);
    } catch {
      return { ok: false, status: 0, data: null, pending: null, error: "Could not reach the store. Check your connection." };
    }
  };

  const snapshot = (patch: Partial<PersistProductEditOutcome>): PersistProductEditOutcome => ({
    ok: false,
    version: nextVersion,
    rows: nextRows,
    savedRows: nextSavedRows,
    savedOptions: nextSavedOptions,
    savedCollectionIds,
    collectionVersions,
    productSaved, part, completed,
    conflict: false,
    ...patch,
  });

  const problem = variantPriceProblem(input.rows, input.currency);
  if (problem) return snapshot({ part: "Variants", error: problem });

  if (Object.keys(input.payload).length) {
    const res = await write<{ id: string; version: number }>(`/products/${input.productId}`, {
      method: "PATCH",
      body: { ...input.payload, expectedVersion: input.version },
    });
    if (res.pending) return snapshot({ pendingRequestId: res.pending.requestId });
    if (res.status === 409) return snapshot({ conflict: true });
    if (!res.ok || !res.data) return snapshot({ error: res.error ?? "Could not save the product." });

    nextVersion = res.data.version;
    productSaved = true;
    completed.push(part);
  }

  part = "Variants";
  const originals = new Map(input.savedRows.map(row => [row.id, row]));
  const definitions = (options: OptionDef[]) => options
    .map(o => ({ name: o.name.trim(), values: o.values.map(v => v.trim()).filter(Boolean) }))
    .filter(o => o.name && o.values.length);
  const activeOptions = definitions(input.options);
  const optionsChanged = JSON.stringify(activeOptions) !== JSON.stringify(definitions(input.savedOptions))
    || input.rows.length !== input.savedRows.length
    || input.rows.some(row => !originals.has(row.id)
      || JSON.stringify(row.selectedOptions) !== JSON.stringify(originals.get(row.id)?.selectedOptions));

  if (optionsChanged || JSON.stringify(input.rows) !== JSON.stringify(input.savedRows)) {
    for (const row of input.rows) {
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
  }

  const serialize = (r: GridVariantRow) => variantGridRowToPayload(r, input.currency, activeOptions.length > 0);
  const changes = (row: GridVariantRow, saved: GridVariantRow): Partial<VariantGridPayload> => {
    const before = serialize(saved);
    return Object.fromEntries(Object.entries(serialize(row)).filter(([key, value]) => {
      if (key === "id" || key === "options" || saved.unknown?.includes(key)) return false;
      // The options writer ignores quantities for untracked variants. The
      // standalone stock endpoint would otherwise apply a now-hidden draft.
      if (row.tracked === false && (key === "onHand" || key === "locationStocks")) return false;
      if (key === "locationStocks") return Array.isArray(value) && value.length > 0;
      return value !== undefined && value !== before[key as keyof typeof before];
    }));
  };

  if (optionsChanged && input.rows.length) {
    const payloadOptions =
      activeOptions.length > 0
        ? activeOptions
        : [{ name: "Title", values: [input.rows[0]?.title || "Default Title"] }];

    if (input.rows.some(row => row.unknown?.includes("priceMinor"))) {
      return snapshot({ error: "Reload to get all variant prices before saving." });
    }
    const payloadVariants = input.rows.map(row => {
      const current = serialize(row);
      const saved = originals.get(row.id);
      if (!saved) return current;
      return { id: row.id, options: current.options, priceMinor: current.priceMinor, ...changes(row, saved) };
    });

    // PUT checks only the product version. Keep the fresh read adjacent to the write.
    const fresh = await input.readProduct?.().catch(() => null);
    if (!fresh?.variants) return snapshot({ error: "Could not check the latest variants. Try saving again." });
    const problem = checkReplacement(input, fresh.variants, payloadVariants);
    if (problem) return snapshot({ conflict: true, error: problem });
    if (fresh.version !== nextVersion) return snapshot({ conflict: true });

    const optRes = await write<{ version: number; variants: { id: string; title: string; version: number; priceMinor?: string; sku?: string | null; mediaId?: string | null }[] }>(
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
      return returned ? {
        ...base, id: returned.id, title: returned.title, version: returned.version,
        ...(returned.priceMinor !== undefined ? { price: minorToInput(returned.priceMinor, input.currency) } : {}),
        ...(returned.sku !== undefined ? { sku: returned.sku ?? "" } : {}),
        ...(returned.mediaId !== undefined ? { mediaId: returned.mediaId } : {}),
      } : base;
    });
    nextSavedRows = nextRows;
    nextSavedOptions = input.options;
    nextVersion = optRes.data.version;
    completed.push(part);
  } else if (!optionsChanged) {
    for (const row of input.rows) {
      const saved = originals.get(row.id)!;
      const { onHand, locationStocks, ...patch } = changes(row, saved);
      const stocks: { locationId?: string; onHand: number }[] = locationStocks ??
        (typeof onHand === "number" ? [{ onHand }] : []);
      if (!Object.keys(patch).length && !stocks.length) continue;
      part = `Variant ${row.title}`;
      if (saved.unknown?.includes("version")) return snapshot({ error: "Reload to check the variant version." });

      let baseline = saved;
      let draft = row;
      // Advance both snapshots after each response. A later location can still fail.
      const sync = (version: number) => {
        baseline = { ...baseline, version };
        draft = { ...draft, version };
        nextRows = nextRows.map(r => r.id === row.id ? draft : r);
        nextSavedRows = nextSavedRows.map(r => r.id === row.id ? baseline : r);
        completed.push(part);
      };

      if (Object.keys(patch).length) {
        const result = await write<{ version: number }>(`/variants/${row.id}`, {
          method: "PATCH", body: { expectedVersion: baseline.version, ...patch },
        });
        if (result.pending) return snapshot({ pendingRequestId: result.pending.requestId });
        if (!result.ok || !result.data) return snapshot({ conflict: result.status === 409, error: result.error ?? "Could not save variant." });
        draft = { ...row, sku: row.sku.trim(), barcode: row.barcode.trim() };
        baseline = { ...draft, onHand: saved.onHand, available: saved.available,
          ...(saved.locationLevels ? { locationLevels: saved.locationLevels } : {}) };
        sync(result.data.version);
      }
      for (const stock of stocks) {
        const place = row.locationLevels?.find(l => l.locationId === stock.locationId);
        part = `Stock for ${row.title}${place ? " at " + place.locationName : ""}`;
        const result = await write<{ version: number }>(`/variants/${row.id}/stock`, {
          method: "PUT", body: { expectedVersion: baseline.version, reason: "correction", ...stock },
        });
        if (result.pending) return snapshot({ pendingRequestId: result.pending.requestId });
        if (!result.ok || !result.data) {
          return snapshot({ conflict: result.status === 409 && !/cannot set .* on hand/i.test(result.error ?? ""),
            error: result.error ?? "Could not save stock." });
        }
        if (place) {
          const mark = (r: GridVariantRow) => ({ ...r, locationLevels: r.locationLevels!.map(l =>
            l.locationId === place.locationId ? { ...l, savedOnHand: place.onHand } : l) });
          baseline = mark(setLocationOnHand(baseline, place.locationId, place.onHand));
          draft = mark(draft);
        } else {
          baseline = setOnHand(baseline, row.onHand);
        }
        sync(result.data.version);
      }
    }
  }

  part = "Collections";
  const added = input.collectionIds.filter((id) => !savedCollectionIds.includes(id));
  const removed = savedCollectionIds.filter((id) => !input.collectionIds.includes(id));

  for (const colId of added) {
    const colRes = await write<{ version?: number }>(
      `/collections/${colId}/products/${input.productId}?expectedVersion=${collectionVersions[colId] ?? 1}`,
      { method: "PUT" },
    );
    if (colRes.pending) return snapshot({ pendingRequestId: colRes.pending.requestId });
    if (colRes.ok) {
      completed.push("Collection membership");
      if (typeof colRes.data?.version === "number") collectionVersions[colId] = colRes.data.version;
      savedCollectionIds = [...savedCollectionIds, colId];
    } else if (colRes.status === 409) {
      return snapshot({ error: colRes.error ?? "A collection changed since you opened this product. Reload and try again." });
    } else {
      return snapshot({ error: colRes.error ?? "Could not update product collections." });
    }
  }

  for (const colId of removed) {
    const colRes = await write<{ version?: number }>(
      `/collections/${colId}/products/${input.productId}?expectedVersion=${collectionVersions[colId] ?? 1}`,
      { method: "DELETE" },
    );
    if (colRes.pending) return snapshot({ pendingRequestId: colRes.pending.requestId });
    if (colRes.ok) {
      completed.push("Collection membership");
      if (typeof colRes.data?.version === "number") collectionVersions[colId] = colRes.data.version;
      savedCollectionIds = savedCollectionIds.filter((id) => id !== colId);
    } else if (colRes.status === 409) {
      return snapshot({ error: colRes.error ?? "A collection changed since you opened this product. Reload and try again." });
    } else {
      return snapshot({ error: colRes.error ?? "Could not update product collections." });
    }
  }

  return snapshot({ ok: true });
}
