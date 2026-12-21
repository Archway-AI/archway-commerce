import type { ProductSummary, VariantDetail } from "../../../../lib/engine-types.ts";
import { fractionDigitsForCurrency } from "../../../../lib/format.ts";

type BulkVariant = VariantDetail & { version: number; currency: string; taxable: boolean; hsCode: string | null };
export type BulkProduct = Omit<ProductSummary, "variants"> & { variants: BulkVariant[] };

const productFields = { title: "Product title", status: "Status", vendor: "Vendor", productType: "Product type", tags: "Tags" };
export const fields = {
  ...productFields, sku: "Variant SKU", priceMinor: "Price", compareAtPriceMinor: "Compare-at price",
  taxable: "Taxable", inventoryPolicy: "Inventory policy", weight: "Weight (g)", hsCode: "HS code",
};
export type Field = keyof typeof fields;
export const columns = Object.keys(fields) as Field[];
type Cells = Partial<Record<Field, string>>;
export type GridRow = { product: BulkProduct; variant: BulkVariant | undefined; values: Cells };
export type Edits = Record<number, Cells>;

// Split and join digits directly so a major-unit decimal never passes through floating-point arithmetic.
function displayAmount(value: string | number | null | undefined, currency: string) {
  if (value == null) return "";
  const digits = fractionDigitsForCurrency(currency);
  const raw = String(value).padStart(digits + 1, "0");
  return digits ? `${raw.slice(0, -digits)}.${raw.slice(-digits)}` : raw;
}

function minorUnits(value: string, currency: string) {
  const digits = fractionDigitsForCurrency(currency);
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > digits) return null;
  const amount = Number(whole + fraction.padEnd(digits, "0"));
  return Number.isSafeInteger(amount) ? amount : null;
}

export function gridRows(products: BulkProduct[]): GridRow[] {
  return products.flatMap((product) => {
    const variants = product.variants.length ? product.variants : [undefined];
    return variants.map((variant, index) => {
      const values: Cells = index === 0 ? {
        title: product.title, status: product.status, vendor: product.vendor ?? "",
        productType: product.productType ?? "", tags: product.tags?.join(", ") ?? "",
      } : {};
      if (variant) {
        values.sku = variant.sku ?? "";
        values.priceMinor = displayAmount(variant.priceMinor, variant.currency);
        values.compareAtPriceMinor = displayAmount(variant.compareAtMinor, variant.currency);
        values.taxable = variant.taxable ? "Yes" : "No";
        values.inventoryPolicy = variant.inventoryPolicy ?? "deny";
        values.weight = String(variant.weightGrams ?? "");
        values.hsCode = variant.hsCode ?? "";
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
    case "priceMinor":
      if (field === "compareAtPriceMinor" && !text) return;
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
    const changed = columns.filter((field) => changes[field] !== undefined && changes[field] !== values[field]);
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
        patch[field] = field === "tags" ? splitTags(value) : value;
      } else if (variant) {
        detail ??= { variantId: variant.id, expectedVersion: variant.version };
        switch (field) {
          case "priceMinor":
          case "compareAtPriceMinor":
            detail[field] = minorUnits(value, variant.currency);
            break;
          case "taxable":
            detail.taxable = value === "Yes";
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
