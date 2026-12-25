// A single governed write. The planner pins even omitted versions, so an approval
// can never apply a change to a different starting price.
import { and, eq, inArray } from "drizzle-orm";
import { weightToGrams } from "../admin-graphql/gids.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { products, variants } from "../db/schema.ts";
import { priceChangePercent } from "../governance/actions.ts";
import type { Params } from "../governance/port.ts";
import { minorAsNumber } from "../money/money.ts";
import { tagList } from "../orders/common.ts";
import { requireVersion, updateProduct } from "./catalog.ts";
import { assertKnownKeys, object, productInput, readers, UserError, uuid, variantInput, WriteError } from "./input.ts";
import { setLevelPolicy } from "./variants.ts";

const MAX_VARIANTS = 1000;
const units = { g: "GRAMS", kg: "KILOGRAMS", lb: "POUNDS", oz: "OUNCES" };

function uniqueId(value: unknown, field: string, seen: Set<string>) {
  const id = uuid(value, field);
  if (seen.has(id)) throw new UserError(400, `Duplicate ${field}`, { field });
  seen.add(id);
  return id;
}

function checkLength(value: string | null | undefined, field: string, max = 255) {
  if (value && value.length > max) throw new UserError(400, `${field} must be at most ${max} characters`, { field });
}

function variantEdit(raw: unknown, prefix: string, seen: Set<string>) {
  const { variantId, expectedVersion, weight, weightUnit, compareAtPriceMinor, ...fields } = object(raw, prefix);
  assertKnownKeys(fields, ["sku", "barcode", "priceMinor", "costMinor", "taxable", "inventoryTracked", "requiresShipping", "inventoryPolicy", "hsCode"], prefix);
  const id = uniqueId(variantId, `${prefix}.variantId`, seen);
  const unit = weightUnit === undefined ? "g" : readers.oneOf("g", "kg", "lb", "oz")(weightUnit, `${prefix}.weightUnit`);
  if ((weight === undefined && weightUnit !== undefined) ||
      (weight != null && (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0))) {
    throw new UserError(400, "Supply a nonnegative weight or null to clear it", { field: `${prefix}.weight` });
  }
  const weightGrams = weight == null ? weight : weightToGrams(weight, units[unit]);
  const patch = variantInput({ ...fields, compareAtMinor: compareAtPriceMinor, weightGrams }, { prefix });
  checkLength(patch.sku, `${prefix}.sku`);
  checkLength(patch.barcode, `${prefix}.barcode`);
  if (Object.values(patch).every((v) => v === undefined)) throw new UserError(400, "Provide a variant edit", { field: prefix });
  return { id, expected: readers.optional(readers.int32)(expectedVersion, `${prefix}.expectedVersion`), patch };
}

export function bulkEditInput(raw: unknown) {
  const body = object(raw, "body");
  assertKnownKeys(body, ["rows"]);
  if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length > 100) {
    throw new UserError(400, "Provide 1 to 100 product rows", { field: "rows" });
  }
  const productIds = new Set<string>();
  const variantIds = new Set<string>();
  return body.rows.map((row, i) => {
    const prefix = `rows[${i}]`;
    const { productId, expectedProductVersion, variants = [], ...fields } = object(row, prefix);
    const id = uniqueId(productId, `${prefix}.productId`, productIds);
    const expected = readers.optional(readers.int32)(expectedProductVersion, `${prefix}.expectedProductVersion`);
    assertKnownKeys(fields, ["title", "status", "vendor", "productType", "tags", "categoryId", "seoTitle", "seoDescription", "discountable", "taxCode"], prefix);
    if (fields.status !== undefined) readers.oneOf("active", "draft", "archived", "unlisted")(fields.status, `${prefix}.status`);
    const { seoTitle, seoDescription, ...restFields } = fields;
    const seo = seoTitle !== undefined || seoDescription !== undefined
      ? {
          ...(seoTitle !== undefined ? { title: seoTitle } : {}),
          ...(seoDescription !== undefined ? { description: seoDescription } : {}),
        }
      : undefined;
    const patch = productInput({ ...restFields, ...(seo ? { seo } : {}) }, { prefix });
    checkLength(patch.vendor, `${prefix}.vendor`);
    checkLength(patch.productType, `${prefix}.productType`);
    checkLength(patch.categoryId, `${prefix}.categoryId`);
    checkLength(patch.seoTitle, `${prefix}.seoTitle`);
    checkLength(patch.seoDescription, `${prefix}.seoDescription`, 500);
    if (patch.tags) patch.tags = tagList(patch.tags, `${prefix}.tags`);
    if (!Array.isArray(variants) || variantIds.size + variants.length > MAX_VARIANTS) {
      throw new UserError(400, `Supply an array with at most ${MAX_VARIANTS} variants across all rows`, { field: `${prefix}.variants` });
    }
    if (!variants.length && !Object.keys(fields).length) throw new UserError(400, "Provide a product or variant edit", { field: prefix });
    return { id, expected, patch, edits: variants.map((v, j) => variantEdit(v, `${prefix}.variants[${j}]`, variantIds)) };
  });
}

type Rows = ReturnType<typeof bulkEditInput>;

// Read in the same order as catalog writes, products before variants. During
// execution take the locks before rechecking the full batch and writing any row.
async function snapshot(db: Queryable, orgId: string, rows: Rows, lock: boolean) {
  const productQuery = db.select({ id: products.id, version: products.version }).from(products)
    .where(and(eq(products.orgId, orgId), inArray(products.id, rows.map((r) => r.id)))).orderBy(products.id);
  const productRows = await (lock ? productQuery.for("no key update") : productQuery);
  const productVersions = Object.fromEntries(productRows.map((p) => [p.id, p.version]));
  const ids = rows.flatMap((r) => r.edits.map((v) => v.id));
  const variantQuery = db.select({ id: variants.id, productId: variants.productId, version: variants.version, priceMinor: variants.priceMinor })
    .from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, ids))).orderBy(variants.id);
  const variantRows = ids.length ? await (lock ? variantQuery.for("no key update") : variantQuery) : [];
  const byId = new Map(variantRows.map((v) => [v.id, v]));
  const variantVersions = Object.fromEntries(variantRows.map((v) => [v.id, v.version]));
  let largest: number | undefined;
  for (const row of rows) {
    if (productVersions[row.id] === undefined) throw new WriteError(404, "Product not found");
    if (row.expected !== undefined) requireVersion(row.expected, productVersions[row.id]);
    for (const { id, expected, patch } of row.edits) {
      const v = byId.get(id);
      if (!v || v.productId !== row.id) throw new WriteError(404, "Variant not found on this product");
      if (expected !== undefined) requireVersion(expected, v.version);
      if (patch.priceMinor === undefined) continue;
      const fromMinor = minorAsNumber(v.priceMinor);
      if (!Number.isSafeInteger(fromMinor)) throw new WriteError(409, "Current price exceeds the supported range");
      const percent = priceChangePercent({ fromMinor, toMinor: minorAsNumber(patch.priceMinor) });
      if (percent === null) throw new WriteError(409, "Unable to measure price change");
      largest = Math.max(largest ?? 0, percent);
    }
  }
  // Infinity is not a JSON number. Keep the zero-price case explicit through approval.
  return { productVersions, variantVersions, ...(largest === undefined ? {} : { maxPriceChangePercent: largest === Infinity ? "infinity" : largest }) };
}

export async function planBulkEdit(db: Db, orgId: string, body: Params) {
  const rows = bulkEditInput(body);
  return { body, ...await withOrg(orgId, () => snapshot(db, orgId, rows, false)) };
}

export async function runBulkEdit(tx: Tx, orgId: string, params: Params) {
  const rows = bulkEditInput(params.body);
  const current = await snapshot(tx, orgId, rows, true);
  const productVersions = object(params.productVersions, "productVersions");
  const variantVersions = object(params.variantVersions, "variantVersions");
  if (current.maxPriceChangePercent !== params.maxPriceChangePercent ||
      Object.entries(current.productVersions).some(([id, version]) => productVersions[id] !== version) ||
      Object.entries(current.variantVersions).some(([id, version]) => variantVersions[id] !== version)) {
    throw new WriteError(409, "Version conflict. Reload the products before editing again.");
  }

  const results = [];
  for (const row of rows) {
    const edited = [];
    for (const { id, patch } of row.edits) {
      const version = current.variantVersions[id] + 1;
      const { sku, barcode, priceMinor, compareAtMinor, costMinor, taxable, inventoryTracked, requiresShipping, inventoryPolicy, weightGrams, hsCode } = patch;
      await tx.update(variants).set({ sku, barcode, priceMinor, compareAtMinor, costMinor, taxable, inventoryTracked, requiresShipping, inventoryPolicy, weightGrams, hsCode, version })
        .where(and(eq(variants.orgId, orgId), eq(variants.productId, row.id), eq(variants.id, id)));
      if (inventoryPolicy !== undefined) await setLevelPolicy(tx, orgId, id, inventoryPolicy);
      edited.push({ variantId: id, version });
    }
    // One version, search refresh, smart collection sync and outbox event per product.
    const product = await updateProduct(tx, orgId, row.id, current.productVersions[row.id], row.patch);
    results.push({ productId: row.id, version: product.version, variants: edited });
  }
  return { updated: results.length, rows: results };
}
