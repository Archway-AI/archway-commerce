// Build the product editor's variant grid from every combination of options.
import type { VariantDetail } from "./engine-types.ts";
import { minorUnits, moneyProblem, PRICE_REQUIRED, minorToInput } from "./format.ts";

export type OptionDef = {
  id: string;
  name: string;
  values: string[];
};

export type SelectedOption = { name: string; value: string };

export type VariantLocationRow = {
  locationId: string;
  locationName: string;
  isDefault: boolean;
  onHand: string;
  savedOnHand: string;
  available: number | null;
  committed: number;
  reserved: number;
  unavailable: number;
};

export type GridVariantRow = {
  /** Engine variant UUID when persisted; empty string for a newly generated combination. */
  id: string;
  key: string;
  title: string;
  selectedOptions: SelectedOption[];
  sku: string;
  price: string;
  compareAt: string;
  cost: string;
  weight: string;
  sellWhenOut: boolean | undefined;
  /** The units on hand in all locations; what the engine's stock write takes when per-location levels are absent. */
  onHand: string;
  /** What orders have committed and checkouts hold (read only). */
  held: number;
  stockParts?: { committed: number; reserved: number; unavailable: number };
  /** What can be sold: the variant read's number, moved by edits to on hand or to it. Null for a variant the engine has not counted: a new row, or one not tracked. */
  available: number | null;
  /** Per-location inventory levels for edit mode so editing one location never clobbers another. */
  locationLevels?: VariantLocationRow[];
  /** Whether the store tracks inventory for this variant. */
  tracked: boolean | undefined;
  unknown?: string[];
  barcode: string;
  /** Assigned product media row UUID (base.cm__variants.media_id); null uses the product's featured image. */
  mediaId?: string | null;
  /** Quantity to stock at each location, by location id: the Add product page only. */
  qty: Record<string, string>;
  version: number;
};

/** What is left to sell: the read's available number as edited, or, for a row the engine has not counted, on hand less what is held. Null while on hand is blank. */
export function availableOf(row: Pick<GridVariantRow, "onHand" | "held" | "available">): number | null {
  if (row.onHand.trim() === "") return null;
  if (row.available !== null) return row.available;
  const onHand = Number(row.onHand);
  return Number.isInteger(onHand) ? onHand - row.held : null;
}

/** Changes the on-hand count by the change in available stock. */
export function setAvailable(row: GridVariantRow, available: string): GridVariantRow {
  if (available.trim() === "") return { ...row, onHand: "", available: null };
  const count = Number(available);
  if (!Number.isInteger(count)) return row;
  const current = availableOf(row);
  const onHand = Number(row.onHand);
  const unsellable = current !== null && Number.isInteger(onHand) ? onHand - current : row.held;
  return { ...row, onHand: String(count + unsellable), available: count };
}

/** Changes the on-hand count and moves available by the same amount. With a blank or unparsed count, available falls back to on hand less what is held. */
export function setOnHand(row: GridVariantRow, onHand: string): GridVariantRow {
  const before = Number(row.onHand);
  const after = Number(onHand);
  const { available } = row;
  const counted = available !== null && row.onHand.trim() !== "" && onHand.trim() !== "" && Number.isInteger(before) && Number.isInteger(after);
  return { ...row, onHand, available: counted ? available + after - before : null };
}

/** The list's "N in stock": available summed over the variants that track stock (a variant with no count is not tracked). */
export function stockTotal(variants: readonly { onHand?: number | null; available?: number | null }[]): { tracked: number; total: number } {
  let tracked = 0;
  let total = 0;
  for (const v of variants) {
    const n = v.available ?? v.onHand;
    if (typeof n !== "number") continue;
    tracked += 1;
    total += n;
  }
  return { tracked, total };
}

export function optionComboKey(selected: readonly SelectedOption[]): string {
  return selected.map((s) => `${s.name.trim().toLowerCase()}=${s.value.trim().toLowerCase()}`).join("|");
}

/** Generates the Cartesian product of option values while preserving existing prices, SKUs, stock, and variant IDs. */
export function generateVariantGrid(
  options: readonly OptionDef[],
  existing: readonly GridVariantRow[],
  fallbackPrice = "",
): GridVariantRow[] {
  const validOptions = options
    .map((o) => ({
      name: o.name.trim(),
      values: o.values.map((v) => v.trim()).filter(Boolean),
    }))
    .filter((o) => o.name.length > 0 && o.values.length > 0);

  if (validOptions.length === 0) return [];

  let combos: SelectedOption[][] = [[]];
  for (const opt of validOptions) {
    const next: SelectedOption[][] = [];
    for (const prefix of combos) {
      for (const value of opt.values) {
        next.push([...prefix, { name: opt.name, value }]);
      }
    }
    combos = next;
  }

  const byKey = new Map<string, GridVariantRow>();
  const byTitle = new Map<string, GridVariantRow>();
  for (const row of existing) {
    if (row.selectedOptions.length > 0) byKey.set(optionComboKey(row.selectedOptions), row);
    byTitle.set(row.title.trim().toLowerCase(), row);
  }
  const loneDefault =
    existing.length === 1 && /^default/i.test(existing[0]!.title) ? existing[0] : undefined;
  const usedIds = new Set<string>();
  const usedKeys = new Set<string>();
  const basePrice = existing[0]?.price || fallbackPrice;

  const isUnused = (row: GridVariantRow) => (row.id ? !usedIds.has(row.id) : !usedKeys.has(row.key));
  const subsetMatch = (selectedOptions: SelectedOption[]) => {
    const comboPairs = new Map(selectedOptions.map((s) => [s.name.trim().toLowerCase(), s.value.trim().toLowerCase()]));
    return existing.find(
      (row) =>
        isUnused(row) &&
        row.selectedOptions.length > 0 &&
        row.selectedOptions.length < selectedOptions.length &&
        row.selectedOptions.every((s) => comboPairs.get(s.name.trim().toLowerCase()) === s.value.trim().toLowerCase()),
    );
  };

  return combos.map((selectedOptions, index) => {
    const title = selectedOptions.map((s) => s.value).join(" / ");
    const key = optionComboKey(selectedOptions);
    const matched =
      byKey.get(key) ??
      byTitle.get(title.toLowerCase()) ??
      subsetMatch(selectedOptions) ??
      (index === 0 ? loneDefault : undefined);
    const reuse = matched && isUnused(matched) ? matched : undefined;
    if (reuse?.id) usedIds.add(reuse.id);
    if (reuse) usedKeys.add(reuse.key);

    return {
      id: reuse?.id ?? "",
      key,
      title,
      selectedOptions,
      sku: reuse?.sku ?? "",
      price: reuse?.price ?? basePrice,
      compareAt: reuse?.compareAt ?? "",
      cost: reuse?.cost ?? "",
      weight: reuse?.weight ?? "",
      sellWhenOut: reuse ? reuse.sellWhenOut : false,
      ...(reuse?.unknown ? { unknown: reuse.unknown } : {}),
      onHand: reuse?.onHand ?? "0",
      held: reuse?.held ?? 0,
      ...(reuse?.stockParts && { stockParts: reuse.stockParts }),
      available: reuse?.available ?? null,
      ...(reuse?.locationLevels ? { locationLevels: reuse.locationLevels } : {}),
      tracked: reuse ? reuse.tracked : true,
      barcode: reuse?.barcode ?? "",
      mediaId: reuse?.mediaId ?? null,
      qty: reuse?.qty ?? {},
      version: reuse?.version ?? 1,
    };
  });
}

/** Hydrates an editable variant row from engine data using the shop's currency scale. */
export function variantDetailToGridRow(v: VariantDetail, currency: string): GridVariantRow {
  const selectedOptions =
    v.selectedOptions && v.selectedOptions.length > 0
      ? v.selectedOptions
      : [{ name: "Title", value: v.title ?? "Default Title" }];
  const locationLevels: VariantLocationRow[] | undefined =
    v.inventoryLevels && v.inventoryLevels.length > 0
      ? v.inventoryLevels.map((l) => ({
          locationId: l.locationId,
          locationName: l.locationName,
          isDefault: l.isDefault,
          onHand: String(l.onHand),
          savedOnHand: String(l.onHand),
          available: l.available,
          committed: l.committed,
          reserved: l.reserved,
          unavailable: l.unavailable,
        }))
      : undefined;
  return {
    id: v.id,
    key: optionComboKey(selectedOptions),
    title: v.title ?? "Default Title",
    selectedOptions,
    sku: v.sku ?? "",
    price: minorToInput(v.priceMinor, currency),
    compareAt: minorToInput(v.compareAtMinor, currency),
    cost: minorToInput(v.costMinor, currency),
    weight: v.weightGrams === null || v.weightGrams === undefined ? "" : String(v.weightGrams),
    unknown: ["version", "priceMinor", "barcode", "onHand", "compareAtMinor", "costMinor", "weightGrams", "sku", "mediaId"].filter(key => !(key in v)),
    sellWhenOut: v.inventoryPolicy === undefined ? undefined : v.inventoryPolicy === "continue",
    onHand: v.onHand === null || v.onHand === undefined ? "0" : String(v.onHand),
    held: (v.committed ?? 0) + (v.reserved ?? 0),
    ...(v.committed != null && v.reserved != null && v.onHand != null && v.available != null && {
      stockParts: { committed: v.committed, reserved: v.reserved, unavailable: v.onHand - v.available - v.committed - v.reserved },
    }),
    available: v.available ?? null,
    ...(locationLevels ? { locationLevels } : {}),
    tracked: v.inventoryTracked,
    barcode: v.barcode ?? "",
    mediaId: v.mediaId ?? null,
    qty: {},
    version: v.version ?? 1,
  };
}

function summarizeLocations(levels: readonly VariantLocationRow[]): Pick<GridVariantRow, "onHand" | "available" | "held"> {
  let onHandSum = 0;
  let availSum = 0;
  let allNumeric = true;
  let allAvail = true;
  let held = 0;
  for (const l of levels) {
    held += l.committed + l.reserved;
    const n = Number(l.onHand);
    if (l.onHand.trim() === "" || !Number.isInteger(n)) allNumeric = false;
    else onHandSum += n;
    if (l.available === null) allAvail = false;
    else availSum += l.available;
  }
  return {
    onHand: allNumeric ? String(onHandSum) : "",
    available: allAvail ? availSum : null,
    held,
  };
}

/** Updates only one location's on-hand count and shifts its available by the same delta; every other location stays untouched. */
export function setLocationOnHand(row: GridVariantRow, locationId: string, onHand: string): GridVariantRow {
  const levels = row.locationLevels;
  if (!levels || levels.length === 0) return setOnHand(row, onHand);
  const nextLevels = levels.map((l) => {
    if (l.locationId !== locationId) return l;
    const before = Number(l.onHand);
    const after = Number(onHand);
    const counted =
      l.available !== null &&
      l.onHand.trim() !== "" &&
      onHand.trim() !== "" &&
      Number.isInteger(before) &&
      Number.isInteger(after);
    const nextAvail = counted
      ? l.available! + after - before
      : onHand.trim() !== "" && Number.isInteger(after)
        ? after - l.committed - l.reserved - l.unavailable
        : null;
    return { ...l, onHand, available: nextAvail };
  });
  return { ...row, locationLevels: nextLevels, ...summarizeLocations(nextLevels) };
}

/** Updates only one location's available count and shifts its on-hand by the same delta; every other location stays untouched. */
export function setLocationAvailable(row: GridVariantRow, locationId: string, available: string): GridVariantRow {
  const levels = row.locationLevels;
  if (!levels || levels.length === 0) return setAvailable(row, available);
  const nextLevels = levels.map((l) => {
    if (l.locationId !== locationId) return l;
    if (available.trim() === "") return { ...l, onHand: "", available: null };
    const count = Number(available);
    if (!Number.isInteger(count)) return l;
    const unsellable = l.committed + l.reserved + l.unavailable;
    return { ...l, onHand: String(count + unsellable), available: count };
  });
  return { ...row, locationLevels: nextLevels, ...summarizeLocations(nextLevels) };
}

/** Returns only the locations whose on-hand count changed from their last saved value. */
export function changedLocationStocks(row: Pick<GridVariantRow, "locationLevels">): { locationId: string; onHand: number }[] {
  if (!row.locationLevels || row.locationLevels.length === 0) return [];
  const out: { locationId: string; onHand: number }[] = [];
  for (const l of row.locationLevels) {
    if (l.onHand.trim() === "" || l.onHand.trim() === l.savedOnHand.trim()) continue;
    const n = Number(l.onHand);
    if (Number.isInteger(n) && n >= 0) out.push({ locationId: l.locationId, onHand: n });
  }
  return out;
}

export type VariantGridPayload = {
  id?: string;
  options: SelectedOption[];
  priceMinor: number | null;
  compareAtMinor: number | null;
  costMinor: number | null;
  sku: string | null;
  barcode: string | null;
  inventoryTracked: boolean | undefined;
  weightGrams: number | null;
  inventoryPolicy: "deny" | "continue" | undefined;
  onHand?: number | null;
  locationStocks?: { locationId: string; onHand: number }[];
  mediaId: string | null;
};

/** Check every row, including variants outside the current grid filter. */
export function variantPriceProblem(rows: readonly GridVariantRow[], currency: string) {
  for (const row of rows) {
    for (const [key, label, value] of [
      ["priceMinor", "Price", row.price],
      ["compareAtMinor", "Before price", row.compareAt],
      ["costMinor", "Cost per item", row.cost],
    ] as const) {
      if (row.unknown?.includes(key)) continue;
      const problem = key === "priceMinor" && !value.trim() ? PRICE_REQUIRED : moneyProblem(value, currency, key !== "priceMinor");
      if (problem) return `${label} for ${row.title}. ${problem}`;
    }
  }
  return null;
}

export function variantGridRowToPayload(row: GridVariantRow, currency: string, hasCustomOptions: boolean): VariantGridPayload {
  const hasLocationLevels = Boolean(row.locationLevels && row.locationLevels.length > 0);
  return {
    ...(row.id ? { id: row.id } : {}),
    options: hasCustomOptions
      ? row.selectedOptions
      : [{ name: "Title", value: row.title || "Default Title" }],
    priceMinor: minorUnits(row.price.trim(), currency),
    compareAtMinor: minorUnits(row.compareAt.trim(), currency),
    costMinor: minorUnits(row.cost.trim(), currency),
    sku: row.sku.trim() || null,
    barcode: row.barcode.trim() || null,
    inventoryTracked: row.tracked,
    weightGrams: row.weight === "" ? null : Number(row.weight),
    inventoryPolicy: row.sellWhenOut === undefined ? undefined : row.sellWhenOut ? "continue" : "deny",
    ...(hasLocationLevels
      ? { locationStocks: changedLocationStocks(row) }
      : { onHand: row.onHand === "" ? null : Number(row.onHand) }),
    mediaId: row.mediaId ?? null,
  };
}

/** A product starts with one variant called "Default Title" before it has options. */
export function blankVariantRow(): GridVariantRow {
  return {
    id: "", key: "title=default title", title: "Default Title", selectedOptions: [{ name: "Title", value: "Default Title" }], sku: "", price: "", compareAt: "", cost: "",
    weight: "", sellWhenOut: false, onHand: "0", held: 0, available: null, tracked: true, barcode: "", mediaId: null, qty: {}, version: 1,
  };
}

export type VariantFilterSpec = {
  query?: string | undefined;
  optionValues?: Record<string, string> | undefined;
};

/** Filters variant rows by free-text search (title or SKU) and per-option value selections. */
export function filterVariantRows(rows: readonly GridVariantRow[], filter: VariantFilterSpec): GridVariantRow[] {
  const q = (filter.query ?? "").trim().toLowerCase();
  const optFilters = Object.entries(filter.optionValues ?? {})
    .map(([name, value]) => [name.trim().toLowerCase(), value.trim().toLowerCase()] as const)
    .filter(([, value]) => value.length > 0);
  if (!q && optFilters.length === 0) return [...rows];
  return rows.filter((row) => {
    if (q && !row.title.toLowerCase().includes(q) && !row.sku.toLowerCase().includes(q)) return false;
    for (const [optName, wantedValue] of optFilters) {
      const matched = row.selectedOptions.some(
        (pair) => pair.name.trim().toLowerCase() === optName && pair.value.trim().toLowerCase() === wantedValue,
      );
      if (!matched) return false;
    }
    return true;
  });
}

export type VariantGroup = {
  groupValue: string;
  rows: GridVariantRow[];
};

/** Groups variant rows by the chosen option dimension while preserving first-seen option value order. */
export function groupVariantRows(rows: readonly GridVariantRow[], groupByOption: string): VariantGroup[] {
  const target = groupByOption.trim().toLowerCase();
  if (!target) return [{ groupValue: "", rows: [...rows] }];
  const order: string[] = [];
  const buckets = new Map<string, GridVariantRow[]>();
  for (const row of rows) {
    const pair = row.selectedOptions.find((s) => s.name.trim().toLowerCase() === target);
    const label = pair?.value || "Other";
    let list = buckets.get(label);
    if (!list) {
      list = [];
      buckets.set(label, list);
      order.push(label);
    }
    list.push(row);
  }
  return order.map((groupValue) => ({ groupValue, rows: buckets.get(groupValue)! }));
}

export type BulkVariantEdit = {
  field: "price" | "sku" | "onHand";
  value: string;
  /** In create mode, bulk quantity targets the first location. */
  createLocationId?: string | undefined;
  /** In edit mode with per-location inventory levels, bulk quantity targets only this location. */
  editLocationId?: string | undefined;
};

/** Applies a bulk edit only to rows whose key is in `checkedKeys`, preserving every unrelated row by reference. */
export function applyBulkVariantEditToRows(
  rows: readonly GridVariantRow[],
  checkedKeys: ReadonlySet<string>,
  edit: BulkVariantEdit,
): GridVariantRow[] {
  const val = edit.value.trim();
  if (!val || checkedKeys.size === 0) return [...rows];
  let seq = 0;
  return rows.map((r) => {
    if (!checkedKeys.has(r.key)) return r;
    seq += 1;
    if (edit.field === "price") return { ...r, price: val };
    if (edit.field === "onHand") {
      if (edit.createLocationId) return setQty(r, edit.createLocationId, val);
      if (edit.editLocationId && r.locationLevels && r.locationLevels.length > 0) {
        return setLocationAvailable(r, edit.editLocationId, val);
      }
      return setAvailable(r, val);
    }
    const nextSku = checkedKeys.size > 1 ? (val.endsWith("-") ? `${val}${seq}` : `${val}-${seq}`) : val;
    return { ...r, sku: nextSku };
  });
}

export const setQty = (row: GridVariantRow, locationId: string, value: string): GridVariantRow => ({ ...row, qty: { ...row.qty, [locationId]: value } });

/** `variants` of POST /products: each row as ProductVariantsBulkInput as the engine reads it, with `inventoryQuantities` for every location the shop has. */
export function productCreateVariants(rows: readonly GridVariantRow[], currency: string, hasCustomOptions: boolean, locations: readonly { id: string }[]) {
  const problem = variantPriceProblem(rows, currency);
  if (problem) throw new Error(problem);
  return rows.map((row) => ({
    ...(hasCustomOptions ? { options: row.selectedOptions } : {}),
    priceMinor: minorUnits(row.price.trim(), currency),
    compareAtMinor: minorUnits(row.compareAt.trim(), currency),
    costMinor: minorUnits(row.cost.trim(), currency),
    sku: row.sku.trim() || null,
    barcode: row.barcode.trim() || null,
    weightGrams: row.weight === "" ? null : Number(row.weight),
    inventoryTracked: row.tracked,
    inventoryPolicy: row.sellWhenOut === undefined ? undefined : row.sellWhenOut ? "continue" : "deny",
    ...(row.tracked ? { inventoryQuantities: locations.map((l) => ({ locationId: l.id, availableQuantity: Math.max(0, Math.trunc(Number(row.qty[l.id] || 0)) || 0) })) } : {}),
  }));
}
