import type { ProductSummary, VariantDetail } from "../../../../lib/engine-types.ts";
import { fractionDigitsForCurrency, minorUnits, PRICE_REQUIRED } from "../../../../lib/format.ts";

type BulkVariant = VariantDetail & {
  version: number;
  currency: string;
  taxable: boolean;
  hsCode: string | null;
  barcode?: string | null;
  costMinor?: string | number | null;
  inventoryTracked?: boolean;
  requiresShipping?: boolean;
};
export type BulkProduct = Omit<ProductSummary, "variants"> & { variants: BulkVariant[] };

const productFields = {
  title: "Product title",
  status: "Status",
  categoryId: "Category",
  vendor: "Vendor",
  productType: "Product type",
  tags: "Tags",
  seoTitle: "SEO title",
  seoDescription: "SEO description",
};
export const fields = {
  ...productFields,
  sku: "Variant SKU",
  barcode: "Barcode",
  priceMinor: "Price",
  compareAtPriceMinor: "Before price",
  costMinor: "Cost per item",
  taxable: "Taxable",
  inventoryTracked: "Track quantity",
  inventoryPolicy: "Inventory policy",
  requiresShipping: "Requires shipping",
  weight: "Weight (g)",
  hsCode: "HS code",
};
export type Field = keyof typeof fields;
export const columns = [...new Set<Field>(["title", "status", "priceMinor", "sku", "categoryId", "tags", ...Object.keys(fields) as Field[]])];
export const DEFAULT_HIDDEN_COLUMNS: readonly Field[] = [
  "productType",
  "vendor",
  "seoTitle",
  "seoDescription",
  "barcode",
  "compareAtPriceMinor",
  "costMinor",
  "taxable",
  "inventoryTracked",
  "inventoryPolicy",
  "requiresShipping",
  "weight",
  "hsCode",
];
export const COLUMN_GROUPS: readonly { group: string; fields: readonly Field[] }[] = [
  { group: "General", fields: ["title", "status", "categoryId", "vendor", "productType", "tags"] },
  { group: "Pricing", fields: ["priceMinor", "compareAtPriceMinor", "costMinor", "taxable"] },
  { group: "Inventory", fields: ["sku", "barcode", "inventoryTracked", "inventoryPolicy"] },
  { group: "Shipping", fields: ["requiresShipping", "weight", "hsCode"] },
  { group: "SEO", fields: ["seoTitle", "seoDescription"] },
];
export type BulkCategoryOption = { id: string; name: string };

/** Merges store taxonomy categories with any category labels carried on the loaded products. */
export function categoryOptionsForBulk(
  products: readonly BulkProduct[],
  categories: readonly BulkCategoryOption[] = [],
): BulkCategoryOption[] {
  const hasLabels = categories.length > 0 || products.some((p) => Boolean(p.categoryName));
  if (!hasLabels) return [];
  const byId = new Map<string, string>();
  for (const cat of categories) {
    if (cat.id) byId.set(cat.id, cat.name || cat.id);
  }
  for (const product of products) {
    if (product.categoryId && !byId.has(product.categoryId)) {
      byId.set(product.categoryId, product.categoryName || product.categoryId);
    }
  }
  return [...byId.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
type Cells = Partial<Record<Field, string>>;
export type GridRow = { product: BulkProduct; variant: BulkVariant | undefined; values: Cells };
export type Edits = Record<number, Cells>;
export type CellSelection = { field: Field; anchorRow: number; focusRow: number };

export function toggleCollapsedProduct(collapsed: ReadonlySet<string>, productId: string): Set<string> {
  const next = new Set(collapsed);
  if (next.has(productId)) next.delete(productId);
  else next.add(productId);
  return next;
}

export function visibleGridRows(
  rows: readonly GridRow[],
  collapsedProducts: ReadonlySet<string>,
): Array<{ row: GridRow; index: number; isFirstVariant: boolean; variantCount: number; collapsed: boolean }> {
  const result: Array<{ row: GridRow; index: number; isFirstVariant: boolean; variantCount: number; collapsed: boolean }> = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const isFirstVariant = index === 0 || rows[index - 1]!.product.id !== row.product.id;
    const collapsed = collapsedProducts.has(row.product.id);
    if (!isFirstVariant && collapsed) continue;
    result.push({ row, index, isFirstVariant, variantCount: row.product.variants.length, collapsed });
  }
  return result;
}

export function selectionBounds(sel: CellSelection | null): { field: Field; start: number; end: number } | null {
  if (!sel) return null;
  return { field: sel.field, start: Math.min(sel.anchorRow, sel.focusRow), end: Math.max(sel.anchorRow, sel.focusRow) };
}

export function applyFillRange(rows: readonly GridRow[], edits: Edits, field: Field, fromRow: number, toRow: number, value: string): Edits {
  const start = Math.max(0, Math.min(fromRow, toRow));
  const end = Math.min(rows.length - 1, Math.max(fromRow, toRow));
  let next: Edits | null = null;
  for (let i = start; i <= end; i += 1) {
    if (rows[i]?.values[field] === undefined) continue;
    const current = edits[i]?.[field] ?? rows[i]!.values[field];
    if (current === value) continue;
    next ??= { ...edits };
    next[i] = { ...next[i], [field]: value };
  }
  return next ?? edits;
}

export function applyPasteGrid(
  rows: readonly GridRow[],
  edits: Edits,
  visibleColumns: readonly Field[],
  startRow: number,
  startField: Field,
  clipboardText: string,
): { edits: Edits; applied: number } {
  if (!/[\t\r\n]/.test(clipboardText)) return { edits, applied: 0 };
  const startCol = visibleColumns.indexOf(startField);
  if (startCol < 0) return { edits, applied: 0 };
  const lines = clipboardText.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  let next: Edits | null = null;
  let applied = 0;
  for (let rOff = 0; rOff < lines.length; rOff += 1) {
    const rowIdx = startRow + rOff;
    const row = rows[rowIdx];
    if (!row) break;
    const cells = lines[rOff]!.split("\t");
    for (let cOff = 0; cOff < cells.length; cOff += 1) {
      const field = visibleColumns[startCol + cOff];
      if (!field || row.values[field] === undefined) continue;
      next ??= { ...edits };
      next[rowIdx] = { ...next[rowIdx], [field]: cells[cOff]! };
      applied += 1;
    }
  }
  return { edits: next ?? edits, applied };
}

// Split and join digits directly so a major-unit decimal never passes through floating-point arithmetic.
function displayAmount(value: string | number | null | undefined, currency: string) {
  if (value == null) return "";
  const digits = fractionDigitsForCurrency(currency);
  const raw = String(value).padStart(digits + 1, "0");
  return digits ? `${raw.slice(0, -digits)}.${raw.slice(-digits)}` : raw;
}

export function gridRows(products: BulkProduct[]): GridRow[] {
  return products.flatMap((product) => {
    const variants = product.variants.length ? product.variants : [undefined];
    return variants.map((variant, index) => {
      const values: Cells = index === 0 ? {
        title: product.title, status: product.status, vendor: product.vendor ?? "",
        productType: product.productType ?? "", categoryId: product.categoryId ?? "",
        tags: product.tags?.join(", ") ?? "", seoTitle: product.seoTitle ?? "", seoDescription: product.seoDescription ?? "",
      } : {};
      if (variant) {
        values.sku = variant.sku ?? "";
        values.barcode = variant.barcode ?? "";
        values.priceMinor = displayAmount(variant.priceMinor, variant.currency);
        values.compareAtPriceMinor = displayAmount(variant.compareAtMinor, variant.currency);
        values.costMinor = displayAmount(variant.costMinor, variant.currency);
        values.taxable = variant.taxable ? "Yes" : "No";
        values.inventoryTracked = variant.inventoryTracked === false ? "No" : "Yes";
        values.inventoryPolicy = variant.inventoryPolicy ?? "deny";
        values.requiresShipping = variant.requiresShipping === false ? "No" : "Yes";
        values.weight = String(variant.weightGrams ?? "");
        values.hsCode = variant.hsCode ?? "";
      }
      for (const field of columns) {
        if (!(field in values)) continue;
        const key = field === "compareAtPriceMinor" ? "compareAtMinor" : field === "weight" ? "weightGrams" : field;
        const source = field in productFields ? product : variant;
        if (!source || !Object.hasOwn(source, key)) delete values[field];
      }
      return { product, variant, values };
    });
  });
}

function splitTags(value: string) {
  return value.split(",").map((tag) => tag.trim()).filter(Boolean);
}

export function cellError(field: Field, value: string, currency: string) {
  const text = value.trim();
  switch (field) {
    case "compareAtPriceMinor":
    case "costMinor":
    case "priceMinor":
      if (field === "priceMinor" && !text) return PRICE_REQUIRED;
      if ((field === "compareAtPriceMinor" || field === "costMinor") && !text) return;
      if (minorUnits(text, currency) === null) return `Enter a nonnegative ${currency} amount with up to ${fractionDigitsForCurrency(currency)} decimal places.`;
      return;
    case "weight":
      if (text && (!/^\d+$/.test(text) || Number(text) > 2147483647)) return "Enter whole grams from 0 to 2147483647.";
      return;
    case "hsCode":
      if (text && (text.length > 40 || !/^\d{4,12}(\.\d{1,4})*$/.test(text))) return "Use 4–12 digits with optional dotted groups, e.g. 6109.10.";
      return;
    case "tags": {
      const tags = splitTags(text);
      if (tags.length > 250 || tags.some((tag) => tag.length > 255 || /\p{Cc}/u.test(tag))) return "Use up to 250 comma-separated tags of 255 characters each without control characters.";
      return;
    }
    case "seoDescription":
      if (text.length > 500) return "Use 500 characters or fewer.";
      return;
    default:
      if (field === "title" && !text) return "Enter a title.";
      if (text.length > 255) return "Use 255 characters or fewer.";
  }
}

type VariantPatch = { variantId: string; expectedVersion: number } & Record<string, unknown>;
type ProductPatch = { productId: string; expectedProductVersion: number; variants?: VariantPatch[] } & Record<string, unknown>;

export function prepareBatch(rows: GridRow[], edits: Edits) {
  const products = new Map<string, ProductPatch>();
  let cells = 0;
  let changedRows = 0;
  let variants = 0;
  let invalid: Field | undefined;

  rows.forEach(({ product, variant, values }, index) => {
    const changes = edits[index];
    if (!changes) return;
    const changed = columns.filter((field) => values[field] !== undefined && changes[field] !== undefined && changes[field] !== values[field]);
    if (!changed.length) return;
    changedRows++;
    cells += changed.length;
    const patch: ProductPatch = products.get(product.id) ?? { productId: product.id, expectedProductVersion: product.version };
    products.set(product.id, patch);
    let detail: VariantPatch | undefined;
    for (const field of changed) {
      const value = changes[field]!.trim();
      if (cellError(field, value, variant?.currency ?? "")) {
        invalid ??= field;
        continue;
      }
      if (field in productFields) {
        if (field === "tags") patch[field] = splitTags(value);
        else if (field === "categoryId" || field === "seoTitle" || field === "seoDescription") patch[field] = value || null;
        else patch[field] = value;
      } else if (variant) {
        detail ??= { variantId: variant.id, expectedVersion: variant.version };
        switch (field) {
          case "priceMinor":
          case "compareAtPriceMinor":
          case "costMinor":
            detail[field] = value ? minorUnits(value, variant.currency) : null;
            break;
          case "taxable":
          case "inventoryTracked":
          case "requiresShipping":
            detail[field] = value === "Yes";
            break;
          case "weight":
            detail.weight = value ? Number(value) : null;
            if (value) detail.weightUnit = "g";
            break;
          default:
            detail[field] = value || null;
        }
      }
    }
    if (detail) {
      (patch.variants ??= []).push(detail);
      variants++;
    }
  });
  const error = invalid ? `Check the highlighted ${fields[invalid]} field before saving.`
    : variants > 1000 ? "Edit at most 1,000 variants at a time." : null;
  return { cells, changedRows, error, body: error ? null : { rows: [...products.values()] } };
}
