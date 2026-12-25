// What the importer reads back from Archway: a product as the admin sees it (variants with their option values and stock, media, metafields),
// with a bounded reader for the product CSV export.
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Db, Queryable } from "../db/client.ts";
import {
  inventoryLevels, locations, media, metafields, productOptions, productOptionValues, products, shops, variantOptionValues, variants,
} from "../db/schema.ts";
import { fractionDigits } from "../format.ts";
import { stillOf } from "../catalog/media-view.ts";
import type { CsvRow } from "./csv.ts";

export const decimalOf = (minor: bigint | string | null, currency: string): string => {
  if (minor === null) return "";
  const amount = BigInt(minor);
  const d = fractionDigits(currency);
  const s = (amount < 0n ? -amount : amount).toString().padStart(d + 1, "0");
  return `${amount < 0n ? "-" : ""}${d === 0 ? s : `${s.slice(0, -d)}.${s.slice(-d)}`}`;
};

export type ProductView = Awaited<ReturnType<typeof readProductView>>;

async function loadProducts(db: Queryable, orgId: string, where: SQL | undefined, limit = 100) {
  const rows = await db.select().from(products).where(and(eq(products.orgId, orgId), where)).orderBy(asc(products.handle)).limit(limit);
  if (!rows.length) return [];
  const ids = rows.map((p) => p.id);
  const vs = await db.select().from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.productId, ids))).orderBy(asc(variants.position));
  const vids = vs.map((v) => v.id);
  const opts = vids.length ? await db.select({ variantId: variantOptionValues.variantId, optionProductId: productOptions.productId, name: productOptions.name, value: productOptionValues.name, position: productOptions.position })
    .from(variantOptionValues)
    .innerJoin(productOptions, and(eq(productOptions.orgId, variantOptionValues.orgId), eq(productOptions.id, variantOptionValues.optionId)))
    .innerJoin(productOptionValues, and(eq(productOptionValues.orgId, variantOptionValues.orgId), eq(productOptionValues.id, variantOptionValues.optionValueId)))
    // Only the product's own options: a combined-listing child's variant also links to its parent's, and those are not the child's to export.
    .where(and(eq(variantOptionValues.orgId, orgId), inArray(variantOptionValues.variantId, vids), inArray(productOptions.productId, ids))).orderBy(asc(productOptions.position)) : [];
  const stock = vids.length ? await db.select({ variantId: inventoryLevels.variantId, onHand: sql<number>`sum(${inventoryLevels.onHand})::int` }).from(inventoryLevels)
    .where(and(eq(inventoryLevels.orgId, orgId), inArray(inventoryLevels.variantId, vids))).groupBy(inventoryLevels.variantId) : [];
  // Stock at the location `PUT /variants/:id/stock` writes to (the default, else the first active one by id): what a CSV's "Variant Inventory Qty" is compared with.
  const [setsAt] = await db.select({ id: locations.id }).from(locations).where(and(eq(locations.orgId, orgId), eq(locations.active, true))).orderBy(sql`${locations.isDefault} desc`, locations.id).limit(1);
  const stockAtDefault = vids.length && setsAt ? await db.select({ variantId: inventoryLevels.variantId, onHand: inventoryLevels.onHand }).from(inventoryLevels)
    .where(and(eq(inventoryLevels.orgId, orgId), inArray(inventoryLevels.variantId, vids), eq(inventoryLevels.locationId, setsAt.id))) : [];
  const ms = await db.select().from(media).where(and(eq(media.orgId, orgId), inArray(media.productId, ids))).orderBy(asc(media.position));
  const mf = await db.select().from(metafields).where(and(eq(metafields.orgId, orgId), eq(metafields.ownerType, "PRODUCT"), inArray(metafields.ownerId, ids))).orderBy(asc(metafields.legacyId));
  const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const byProduct = Map.groupBy(vs, (v) => v.productId);
  const optionsByVariant = Map.groupBy(opts, (o) => o.variantId);
  const mediaByProduct = Map.groupBy(ms, (m) => m.productId);
  const metafieldsByProduct = Map.groupBy(mf, (m) => m.ownerId);
  const stillByMedia = new Map(ms.map((m) => [m.id, stillOf(m)?.url ?? null]));
  const stockByVariant = new Map(stock.map((s) => [s.variantId, s.onHand]));
  const defaultStockByVariant = new Map(stockAtDefault.map((s) => [s.variantId, s.onHand]));
  return rows.map((p) => ({
    product: p, currency: shop.currency,
    variants: (byProduct.get(p.id) ?? []).map((v) => ({
      row: v,
      options: (optionsByVariant.get(v.id) ?? []).filter((o) => o.optionProductId === v.productId).map((o) => ({ name: o.name, value: o.value })),
      stock: stockByVariant.get(v.id), onHandAtDefault: defaultStockByVariant.get(v.id) ?? 0,
      image: v.mediaId ? stillByMedia.get(v.mediaId) ?? null : null,
    })),
    media: mediaByProduct.get(p.id) ?? [], metafields: metafieldsByProduct.get(p.id) ?? [],
  }));
}

/** A product by handle, in the admin's JSON, or null. Money in minor units as numbers (every price here is far below 2^53). */
export async function readProductView(db: Queryable, orgId: string, handle: string, includeSourceIds = false) {
  const [x] = await loadProducts(db, orgId, eq(products.handle, handle));
  if (!x) return null;
  const p = x.product;
  return {
    id: p.id, ...(includeSourceIds ? { shopifyId: p.shopifyId } : {}), version: p.version, categoryId: p.categoryId, isGiftCard: p.isGiftCard, taxCode: p.taxCode, discountable: p.discountable, handle: p.handle, title: p.title, descriptionHtml: p.descriptionHtml, vendor: p.vendor, productType: p.productType, tags: p.tags, status: p.status,
    seo: { title: p.seoTitle, description: p.seoDescription },
    variants: x.variants.map((v) => ({
      id: v.row.id, ...(includeSourceIds ? { shopifyId: v.row.shopifyId } : {}), version: v.row.version, sku: v.row.sku, options: v.options, priceMinor: Number(v.row.priceMinor), compareAtMinor: v.row.compareAtMinor === null ? null : Number(v.row.compareAtMinor),
      barcode: v.row.barcode, taxable: v.row.taxable, requiresShipping: v.row.requiresShipping, weightGrams: v.row.weightGrams, inventoryPolicy: v.row.inventoryPolicy,
      inventoryTracked: v.row.inventoryTracked, onHand: v.stock ?? 0, onHandAtDefault: v.onHandAtDefault, image: v.image,
    })),
    media: x.media.map((m) => ({ url: m.url, alt: m.alt, position: m.position, kind: m.kind, mimeType: m.mimeType, previewUrl: m.previewUrl })),
    metafields: x.metafields.map((m) => ({ namespace: m.namespace, key: m.key, type: m.type, value: m.value })),
  };
}

export const PRODUCT_HEADERS = [
  "Handle", "Title", "Body (HTML)", "Vendor", "Product Category", "Type", "Tags", "Published", "Option1 Name", "Option1 Value", "Option2 Name", "Option2 Value", "Option3 Name", "Option3 Value",
  "Variant SKU", "Variant Grams", "Variant Inventory Tracker", "Variant Inventory Qty", "Variant Inventory Policy", "Variant Fulfillment Service", "Variant Price", "Variant Compare At Price",
  "Variant Requires Shipping", "Variant Taxable", "Variant Barcode", "Image Src", "Image Position", "Image Alt Text", "Gift Card", "SEO Title", "SEO Description", "Variant Image", "Status", "Tax Code",
];

// Shopify product CSV columns. Legacy labels remain readable by existing CSV consumers.
// https://help.shopify.com/en/manual/products/import-export/using-csv
export async function productCsv(db: Db, orgId: string, where: SQL | undefined) {
  const fields = await db.selectDistinct({ namespace: metafields.namespace, key: metafields.key }).from(metafields)
    .innerJoin(products, and(eq(products.orgId, metafields.orgId), eq(products.id, metafields.ownerId)))
    .where(and(eq(metafields.orgId, orgId), eq(metafields.ownerType, "PRODUCT"), where))
    .orderBy(metafields.namespace, metafields.key);
  const headers = [...PRODUCT_HEADERS, ...fields.map(({ namespace, key }) => `Metafield (product.metafields.${namespace}.${key})`)];
  return { headers, rows: productRows(db, orgId, where, fields) };
}

async function* productRows(db: Db, orgId: string, where: SQL | undefined, fields: { namespace: string; key: string }[]): AsyncGenerator<CsvRow> {
  let after: string | undefined;
  for (;;) {
    const page = await loadProducts(db, orgId, and(where, after === undefined ? undefined : gt(products.handle, after)), 20);
    if (!page.length) return;
    for (const x of page) {
      const p = x.product;
      // The CSV has columns for images only.
      const images = x.media.filter((m) => m.kind === "image");
      const n = Math.max(1, x.variants.length, images.length);
      for (let i = 0; i < n; i++) {
        const v = x.variants[i], m = images[i], first = i === 0;
        const o = (k: number) => v?.options[k];
        yield [
          p.handle, first ? p.title : "", first ? p.descriptionHtml : "", first ? p.vendor : "", first && p.categoryId ? `gid://shopify/TaxonomyCategory/${p.categoryId}` : "", first ? p.productType : "", first ? p.tags.join(", ") : "", first ? p.status === "active" : "",
          o(0)?.name ?? (v ? "Title" : ""), o(0)?.value ?? (v ? "Default Title" : ""), o(1)?.name, o(1)?.value, o(2)?.name, o(2)?.value,
          v?.row.sku, v?.row.weightGrams, v?.row.inventoryTracked ? "shopify" : "", v?.stock, v?.row.inventoryPolicy, v ? (p.isGiftCard ? "gift_card" : "manual") : "",
          v ? decimalOf(v.row.priceMinor, x.currency) : "", v ? decimalOf(v.row.compareAtMinor, x.currency) : "", v?.row.requiresShipping, v?.row.taxable, v?.row.barcode,
          m?.url, m ? m.position + 1 : "", m?.alt, first ? p.isGiftCard : "", first ? p.seoTitle : "", first ? p.seoDescription : "", v?.image, first ? p.status : "", first ? p.taxCode : "",
          ...fields.map((field) => first ? x.metafields.find((m) => m.namespace === field.namespace && m.key === field.key)?.value : ""),
        ];
      }
    }
    after = page[page.length - 1].product.handle;
  }
}
