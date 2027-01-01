// Admin reads for the operator side: products with their variants, stock by variant, customers and the shop's policies. Each list is a page
// of at most 100 in id order with `pageInfo.nextCursor` (the last id), the shape the orders list already has (src/admin/paging.ts). Customers are what an operator
// needs to find one (name, email, marketing state); a redacted customer is listed without personal fields.
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { withReadOnlyOrgTx, withTx, type Queryable, type Tx } from "../db/client.ts";
import { categoryFullName } from "../catalog/taxonomy-path.ts";
import { collectionProducts, collections, customerAddresses, inventoryLevels, media, products, shopPolicies, taxonomyCategories, variants, customers } from "../db/schema.ts";
import { POLICY_TYPES } from "../content/blog.ts";
import { gid } from "../format.ts";
import { credentialOf } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { readProductView } from "../importer/read.ts";
import { readCustomerByEmail } from "../importer/writes.ts";
import { uuid, WriteError } from "./input.ts";
import { smsConsentView } from "../customer/sms-consent.ts";
import { accountState } from "../customer/events.ts";
import type { AdminKit } from "./kit.ts";
import { pageArgs, pageOf } from "./paging.ts";
import { previewCollectionRules } from "./collection-preview.ts";
import { customerTotals } from "./customer-totals.ts";
import { containsSearch, customerFilters, inventoryFilters, productFilters } from "./list-filters.ts";
import { totalOnHandSum } from "../inventory/ledger.ts";
import { featuredStill, hasStill, storedSources, stillUrl } from "../catalog/media-view.ts";

/** What is left to sell: the stock on hand in the pool (not the total, which counts unavailable buckets too) less what orders have committed and checkouts hold. */
const availableOf = (s: { pool: number; committed: number; reserved: number } | undefined): number | null => (s ? s.pool - s.committed - s.reserved : null);

type Stock = { onHand: number; pool: number; committed: number; reserved: number };
const stockTotals = {
  onHand: totalOnHandSum,
  pool: sql<number>`coalesce(sum(${inventoryLevels.onHand}), 0)::int`,
  committed: sql<number>`coalesce(sum(${inventoryLevels.committed}), 0)::int`,
  reserved: sql<number>`coalesce(sum(${inventoryLevels.reserved}), 0)::int`,
};

/** The stock keys of a variant in a product read; untracked: all null. */
const stockFields = (s?: Stock) => ({ onHand: s?.onHand ?? null, committed: s?.committed ?? null, reserved: s?.reserved ?? null, available: availableOf(s) });

const COLLECTION_SORTS = ["title_asc", "title_desc", "products_desc", "products_asc", "updated_desc", "updated_asc"] as const;
type CollectionSort = (typeof COLLECTION_SORTS)[number];
const PRODUCT_SORTS = ["created_desc", "created_asc"] as const;
type ProductSort = (typeof PRODUCT_SORTS)[number];

/** The collections list: each with its product count and whether it is a manual or a smart (rule-based) collection. Paged like the others.
 *  Served by GET /collections when no `handle` is given (the importer's lookup by handle is the same route, in content/blog.ts). */
export async function listCollections(db: Queryable, orgId: string, c: Context) {
  const { limit, after: cursor } = pageArgs(c);
  const rawKind = c.req.query("kind")?.trim();
  if (rawKind && rawKind !== "manual" && rawKind !== "smart") {
    throw new WriteError(400, "kind must be manual or smart");
  }
  const rawStatus = c.req.query("status")?.trim();
  if (rawStatus && rawStatus !== "published" && rawStatus !== "scheduled") {
    throw new WriteError(400, "status must be published or scheduled");
  }
  const rawSort = c.req.query("sort")?.trim();
  if (rawSort && !(COLLECTION_SORTS as readonly string[]).includes(rawSort)) {
    throw new WriteError(400, `sort must be one of ${COLLECTION_SORTS.join(", ")}`);
  }
  const sort = (rawSort || undefined) as CollectionSort | undefined;
  const q = c.req.query("q");

  const productsCountExpr = sql<number>`(select count(*)::int from ${collectionProducts} cp where cp.org_id = ${collections.orgId} and cp.collection_id = ${collections.id})`;
  const cursorProductsCount = sql`(select count(*)::int from ${collectionProducts} cp where cp.org_id = c.org_id and cp.collection_id = c.id)`;

  const rawIds = c.req.query("ids");
  const ids = rawIds ? rawIds.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  if (ids && ids.length > 100) throw new WriteError(400, "Select at most 100 collections");
  const selection = ids?.map((id) => uuid(id, "ids"));

  const where = [
    eq(collections.orgId, orgId),
    selection ? inArray(collections.id, selection) : undefined,
    containsSearch(q, collections.title, collections.handle, collections.id),
    rawKind === "manual" ? isNull(collections.ruleSet) : rawKind === "smart" ? isNotNull(collections.ruleSet) : undefined,
    rawStatus === "published"
      ? sql`(${collections.publishedAt} is null or ${collections.publishedAt} <= now())`
      : rawStatus === "scheduled"
        ? sql`${collections.publishedAt} > now()`
        : undefined,
  ];

  if (cursor) {
    switch (sort) {
      case "title_asc":
        where.push(sql`(lower(${collections.title}), ${collections.id}) > (select lower(c.title), c.id from ${collections} c where c.org_id = ${orgId} and c.id = ${cursor})`);
        break;
      case "title_desc":
        where.push(sql`(lower(${collections.title}), ${collections.id}) < (select lower(c.title), c.id from ${collections} c where c.org_id = ${orgId} and c.id = ${cursor})`);
        break;
      case "products_desc":
        where.push(sql`(${productsCountExpr}, ${collections.id}) < (select ${cursorProductsCount}, c.id from ${collections} c where c.org_id = ${orgId} and c.id = ${cursor})`);
        break;
      case "products_asc":
        where.push(sql`(${productsCountExpr}, ${collections.id}) > (select ${cursorProductsCount}, c.id from ${collections} c where c.org_id = ${orgId} and c.id = ${cursor})`);
        break;
      case "updated_desc":
        where.push(sql`(${collections.updatedAt}, ${collections.id}) < (select c.updated_at, c.id from ${collections} c where c.org_id = ${orgId} and c.id = ${cursor})`);
        break;
      case "updated_asc":
        where.push(sql`(${collections.updatedAt}, ${collections.id}) > (select c.updated_at, c.id from ${collections} c where c.org_id = ${orgId} and c.id = ${cursor})`);
        break;
      default:
        where.push(gt(collections.id, cursor));
        break;
    }
  }

  const orderBy = (() => {
    switch (sort) {
      case "title_asc": return [sql`lower(${collections.title}) asc`, asc(collections.id)];
      case "title_desc": return [sql`lower(${collections.title}) desc`, desc(collections.id)];
      case "products_desc": return [sql`${productsCountExpr} desc`, desc(collections.id)];
      case "products_asc": return [sql`${productsCountExpr} asc`, asc(collections.id)];
      case "updated_desc": return [desc(collections.updatedAt), desc(collections.id)];
      case "updated_asc": return [asc(collections.updatedAt), asc(collections.id)];
      default: return [asc(collections.id)];
    }
  })();

  const rows = await db
    .select({
      id: collections.id,
      handle: collections.handle,
      title: collections.title,
      imageUrl: collections.imageUrl,
      sortOrder: collections.sortOrder,
      ruleSet: collections.ruleSet,
      publishedAt: collections.publishedAt,
      seoTitle: collections.seoTitle,
      seoDescription: collections.seoDescription,
      version: collections.version,
      updatedAt: collections.updatedAt,
      productsCount: productsCountExpr,
    })
    .from(collections)
    .where(and(...where))
    .orderBy(...orderBy)
    .limit(limit + 1);
  const { items, pageInfo } = pageOf(rows, limit);
  return {
    collections: items.map(({ ruleSet, seoTitle, seoDescription, ...r }) => ({
      ...r,
      kind: ruleSet ? "smart" : "manual",
      ruleSet: ruleSet ?? null,
      ...(selection ? { seo: { title: seoTitle, description: seoDescription } } : {}),
    })),
    pageInfo,
  };
}

export function registerAdminReads(app: Hono, kit: AdminKit): void {
  const { org, read, readBody } = kit;
  const readPage = (run: (tx: Tx, orgId: string, c: Context) => Promise<unknown>) =>
    read((db, orgId, c) => withTx(db, tx => run(tx, orgId, c), { orgId, accessMode: "read only" }));

  app.post(`${org}/collections/preview-rules`, read(async (db, orgId, c) => {
    return previewCollectionRules(db, orgId, await readBody(c));
  }));

  app.get(`${org}/products`, read(async (pool, orgId, c) => {
    const rawFields = c.req.query("fields")?.trim();
    if (rawFields !== undefined && rawFields !== "" && rawFields !== "editor_meta") {
      throw new WriteError(400, "fields must be editor_meta");
    }
    if (rawFields === "editor_meta") {
      const rawProductId = c.req.query("productId")?.trim();
      const productId = rawProductId ? uuid(rawProductId, "productId") : null;
      return withReadOnlyOrgTx(pool, orgId, async () => {
        const [vendorRows, typeRows, prevRows, nextRows] = await Promise.all([
          pool.selectDistinct({ vendor: products.vendor }).from(products)
            .where(and(eq(products.orgId, orgId), ne(products.vendor, "")))
            .orderBy(asc(products.vendor)),
          pool.selectDistinct({ productType: products.productType }).from(products)
            .where(and(eq(products.orgId, orgId), ne(products.productType, "")))
            .orderBy(asc(products.productType)),
          productId
            ? pool.select({ id: products.id, title: products.title }).from(products)
                .where(and(
                  eq(products.orgId, orgId),
                  sql`(${products.createdAt}, ${products.id}) > (select p.created_at, p.id from ${products} p where p.org_id = ${orgId} and p.id = ${productId})`,
                ))
                .orderBy(asc(products.createdAt), asc(products.id))
                .limit(1)
            : Promise.resolve([]),
          productId
            ? pool.select({ id: products.id, title: products.title }).from(products)
                .where(and(
                  eq(products.orgId, orgId),
                  sql`(${products.createdAt}, ${products.id}) < (select p.created_at, p.id from ${products} p where p.org_id = ${orgId} and p.id = ${productId})`,
                ))
                .orderBy(desc(products.createdAt), desc(products.id))
                .limit(1)
            : Promise.resolve([]),
        ]);
        return {
          vendors: vendorRows.map((r) => r.vendor),
          productTypes: typeRows.map((r) => r.productType),
          prev: prevRows[0] ?? null,
          next: nextRows[0] ?? null,
        };
      });
    }
    return withTx(pool, async (db) => {
    // The importer's lookup: one product by handle (null when there is none).
    const handle = c.req.query("handle");
    if (handle !== undefined) {
      if (!handle) throw new WriteError(400, "handle is required");
      return { product: await readProductView(db, orgId, handle.toLowerCase()) };
    }
    const { limit, after: cursor } = pageArgs(c);
    const rawSort = c.req.query("sort")?.trim();
    if (rawSort && !(PRODUCT_SORTS as readonly string[]).includes(rawSort)) {
      throw new WriteError(400, `sort must be one of ${PRODUCT_SORTS.join(", ")}`);
    }
    const sort = (rawSort || undefined) as ProductSort | undefined;
    const ids = c.req.query("ids")?.split(",");
    if (ids && ids.length > 100) throw new WriteError(400, "Select at most 100 products");
    const selection = ids?.map(id => uuid(id, "ids"));
    const cursorWhere = (() => {
      if (!cursor) return undefined;
      switch (sort) {
        case "created_desc":
          return sql`(${products.createdAt}, ${products.id}) < (select p.created_at, p.id from ${products} p where p.org_id = ${orgId} and p.id = ${cursor})`;
        case "created_asc":
          return sql`(${products.createdAt}, ${products.id}) > (select p.created_at, p.id from ${products} p where p.org_id = ${orgId} and p.id = ${cursor})`;
        default:
          return gt(products.id, cursor);
      }
    })();
    const orderBy = (() => {
      switch (sort) {
        case "created_desc": return [desc(products.createdAt), desc(products.id)];
        case "created_asc": return [asc(products.createdAt), asc(products.id)];
        default: return [asc(products.id)];
      }
    })();
    const image = db.select({ url: sql<string | null>`${stillUrl(sql`${media}`)}`.as("url") }).from(media)
      .where(and(eq(media.orgId, products.orgId), eq(media.productId, products.id), hasStill(sql`${media}`)))
      .orderBy(sql`(${media.kind} = 'image') desc`, asc(media.position), asc(media.id)).limit(1).as("image");
    const categoryFullNameExpr = categoryFullName(products.orgId, products.categoryId);
    const rows = await db.select({
      id: products.id, handle: products.handle, title: products.title, vendor: products.vendor, productType: products.productType,
      status: products.status, discountable: products.discountable, tags: products.tags, categoryId: products.categoryId,
      categoryName: taxonomyCategories.name, categoryFullName: categoryFullNameExpr,
      seoTitle: products.seoTitle, seoDescription: products.seoDescription,
      version: products.version, updatedAt: products.updatedAt, imageUrl: image.url,
    }).from(products)
      .leftJoin(taxonomyCategories, and(eq(taxonomyCategories.orgId, products.orgId), eq(taxonomyCategories.id, products.categoryId)))
      .leftJoinLateral(image, sql`true`)
      .where(and(eq(products.orgId, orgId), selection ? inArray(products.id, selection) : undefined, cursorWhere, productFilters((key) => c.req.query(key))))
      .orderBy(...orderBy).limit(limit + 1);
    const { items, pageInfo } = pageOf(rows, limit);
    if (!items.length) return { products: [], pageInfo };
    const vs = await db.select({
      id: variants.id, legacyId: variants.legacyId, productId: variants.productId, title: variants.title, sku: variants.sku, barcode: variants.barcode,
      priceMinor: variants.priceMinor, currency: variants.currency, version: variants.version,
      compareAtMinor: variants.compareAtMinor, costMinor: variants.costMinor, taxable: variants.taxable,
      inventoryTracked: variants.inventoryTracked, requiresShipping: variants.requiresShipping, inventoryPolicy: variants.inventoryPolicy,
      weightGrams: variants.weightGrams, hsCode: variants.hsCode,
      hasLevels: sql<boolean>`count(${inventoryLevels.variantId}) > 0`, ...stockTotals,
    }).from(variants)
      .leftJoin(inventoryLevels, and(eq(inventoryLevels.orgId, variants.orgId), eq(inventoryLevels.variantId, variants.id)))
      .where(and(eq(variants.orgId, orgId), inArray(variants.productId, items.map(p => p.id))))
      .groupBy(variants.orgId, variants.id)
      .orderBy(asc(variants.position), asc(variants.id));
    const byProduct = Map.groupBy(vs, v => v.productId);
    return {
      products: items.map(p => ({
        id: p.id, handle: p.handle, title: p.title, vendor: p.vendor, productType: p.productType,
        status: p.status, discountable: p.discountable, tags: p.tags, categoryId: p.categoryId,
        ...(p.categoryName ? { categoryName: p.categoryName } : {}),
        ...(p.categoryFullName ? { categoryFullName: p.categoryFullName } : {}),
        version: p.version,
        updatedAt: p.updatedAt, imageUrl: p.imageUrl,
        ...(selection ? { seoTitle: p.seoTitle, seoDescription: p.seoDescription } : {}),
        variants: (byProduct.get(p.id) ?? []).map(v => ({
          id: v.id, legacyId: String(v.legacyId), title: v.title, sku: v.sku, currency: v.currency, version: v.version,
          ...(selection ? {
            barcode: v.barcode,
            compareAtMinor: v.compareAtMinor === null ? null : String(v.compareAtMinor),
            costMinor: v.costMinor === null ? null : String(v.costMinor),
            taxable: v.taxable, inventoryTracked: v.inventoryTracked, requiresShipping: v.requiresShipping,
            inventoryPolicy: v.inventoryPolicy, weightGrams: v.weightGrams, hsCode: v.hsCode,
          } : {}),
          ...stockFields(v.hasLevels ? v : undefined), priceMinor: String(v.priceMinor),
        })),
      })),
      pageInfo,
    };
    }, { orgId, accessMode: "read only" });
  }));

  app.get(`${org}/products/:productId`, readPage(async (db, orgId, c) => {
    const id = kit.id(c, "productId");
    const [p] = await db.select().from(products).where(and(eq(products.orgId, orgId), eq(products.id, id)));
    if (!p) throw new WriteError(404, "Product not found");

    type BundledVariant = Omit<typeof variants.$inferSelect, "legacyId" | "priceMinor" | "compareAtMinor" | "costMinor" | "createdAt" | "updatedAt"> & {
      legacyId: string;
      priceMinor: string;
      compareAtMinor: string | null;
      costMinor: string | null;
      createdAt: string;
      updatedAt: string;
    };
    type BundledMedia = {
      id: string; legacyId: string; imageLegacyId: string | null; url: string; alt: string | null;
      width: number | null; height: number | null; position: number; kind: "image" | "video" | "external_video" | "model_3d";
      mimeType: string | null; previewUrl: string | null; previewWidth: number | null; previewHeight: number | null; sources: unknown;
    };
    type BundledLevel = {
      variantId: string; locationId: string; locationName: string; isDefault: boolean; locationActive: boolean;
      pool: number; committed: number; reserved: number; damaged: number; qualityControl: number; safetyStock: number; otherUnavailable: number;
    };
    type ProductChildren = {
      variants: BundledVariant[];
      media: BundledMedia[];
      collections: { id: string; title: string }[];
      options: { id: string; name: string; position: number }[];
      optionValues: { id: string; optionId: string; name: string; position: number }[];
      variantOptionValues: { variantId: string; optionId: string; optionValueId: string }[];
      inventoryLevels: BundledLevel[];
    };

    const { rows: [children] } = await db.execute<ProductChildren>(sql`
      with prod_variants as (
        select v.* from base.cm__variants v
        where v.org_id = ${orgId} and v.product_id = ${id}
        order by v.position asc, v.id asc
      ),
      prod_options as (
        select o.* from base.cm__product_options o
        where o.org_id = ${orgId} and o.product_id = ${id}
        order by o.position asc
      )
      select
        coalesce((
          select json_agg(json_build_object(
            'orgId', v.org_id, 'id', v.id, 'legacyId', v.legacy_id::text, 'productId', v.product_id,
            'title', v.title, 'sku', v.sku, 'shopifyId', v.shopify_id, 'barcode', v.barcode,
            'position', v.position, 'priceMinor', v.price_minor::text,
            'compareAtMinor', v.compare_at_minor::text, 'currency', v.currency, 'mediaId', v.media_id,
            'taxable', v.taxable, 'requiresShipping', v.requires_shipping, 'weightGrams', v.weight_grams,
            'lengthMm', v.length_mm, 'widthMm', v.width_mm, 'heightMm', v.height_mm,
            'hsCode', v.hs_code, 'countryHsCodes', v.country_hs_codes, 'provinceOfOrigin', v.province_of_origin,
            'createdAt', v.created_at, 'updatedAt', v.updated_at,
            'countryOfOrigin', v.country_of_origin, 'costMinor', v.cost_minor::text,
            'inventoryPolicy', v.inventory_policy, 'inventoryTracked', v.inventory_tracked, 'version', v.version
          ) order by v.position asc, v.id asc)
          from prod_variants v
        ), '[]'::json) as variants,
        coalesce((
          select json_agg(json_build_object(
            'id', m.id, 'legacyId', m.legacy_id::text, 'imageLegacyId', m.image_legacy_id::text,
            'url', m.url, 'alt', m.alt, 'width', m.width, 'height', m.height,
            'position', m.position, 'kind', m.kind, 'mimeType', m.mime_type,
            'previewUrl', m.preview_url, 'previewWidth', m.preview_width,
            'previewHeight', m.preview_height, 'sources', m.sources
          ) order by m.position asc, m.id asc)
          from base.cm__media m
          where m.org_id = ${orgId} and m.product_id = ${id}
        ), '[]'::json) as media,
        coalesce((
          select json_agg(json_build_object('id', c.id, 'title', c.title) order by c.title asc)
          from base.cm__collection_products cp
          join base.cm__collections c on c.org_id = cp.org_id and c.id = cp.collection_id
          where cp.org_id = ${orgId} and cp.product_id = ${id}
        ), '[]'::json) as collections,
        coalesce((
          select json_agg(json_build_object('id', o.id, 'name', o.name, 'position', o.position) order by o.position asc)
          from prod_options o
        ), '[]'::json) as options,
        coalesce((
          select json_agg(json_build_object('id', ov.id, 'optionId', ov.option_id, 'name', ov.name, 'position', ov.position) order by ov.position asc)
          from base.cm__product_option_values ov
          where ov.org_id = ${orgId} and ov.option_id in (select id from prod_options)
        ), '[]'::json) as "optionValues",
        coalesce((
          select json_agg(json_build_object('variantId', vov.variant_id, 'optionId', vov.option_id, 'optionValueId', vov.option_value_id))
          from base.cm__variant_option_values vov
          where vov.org_id = ${orgId} and vov.variant_id in (select id from prod_variants)
        ), '[]'::json) as "variantOptionValues",
        coalesce((
          select json_agg(json_build_object(
            'variantId', il.variant_id, 'locationId', il.location_id,
            'locationName', l.name, 'isDefault', l.is_default, 'locationActive', l.active,
            'pool', il.on_hand, 'committed', il.committed, 'reserved', il.reserved,
            'damaged', il.damaged, 'qualityControl', il.quality_control,
            'safetyStock', il.safety_stock, 'otherUnavailable', il.other_unavailable
          ) order by l.is_default desc, l.name asc, l.id asc)
          from base.cm__inventory_levels il
          join base.cm__locations l on l.org_id = il.org_id and l.id = il.location_id
          where il.org_id = ${orgId} and il.variant_id in (select id from prod_variants)
        ), '[]'::json) as "inventoryLevels"
    `);

    const vs = children.variants;
    const mediaRows = children.media;
    const colRows = children.collections;
    const optRows = children.options;
    const valRows = children.optionValues;
    const linkRows = children.variantOptionValues;
    const stockOf = new Map<string, Stock>();
    const levelsByVariant = new Map<string, {
      locationId: string;
      locationName: string;
      isDefault: boolean;
      onHand: number;
      available: number;
      committed: number;
      reserved: number;
      unavailable: number;
    }[]>();
    for (const row of children.inventoryLevels) {
      const unavailable = row.damaged + row.qualityControl + row.safetyStock + row.otherUnavailable;
      const total = stockOf.get(row.variantId);
      if (total) {
        total.onHand += row.pool + unavailable;
        total.pool += row.pool;
        total.committed += row.committed;
        total.reserved += row.reserved;
      } else {
        stockOf.set(row.variantId, {
          onHand: row.pool + unavailable,
          pool: row.pool,
          committed: row.committed,
          reserved: row.reserved,
        });
      }
      if (!row.locationActive) continue;
      const bucket = levelsByVariant.get(row.variantId) ?? [];
      bucket.push({
        locationId: row.locationId,
        locationName: row.locationName,
        isDefault: row.isDefault,
        onHand: row.pool + unavailable,
        available: row.pool - row.committed - row.reserved,
        committed: row.committed,
        reserved: row.reserved,
        unavailable,
      });
      levelsByVariant.set(row.variantId, bucket);
    }
    const optById = new Map(optRows.map((o) => [o.id, o]));
    const valById = new Map(valRows.map((v) => [v.id, v]));
    const options = optRows.map((o) => ({
      id: o.id,
      name: o.name,
      position: o.position,
      values: valRows.filter((v) => v.optionId === o.id).map((v) => ({ id: v.id, name: v.name, position: v.position })),
    }));
    const { search: _s, legacyId: _l, ...product } = p;
    return {
      ...product,
      imageUrl: featuredStill(mediaRows)?.url ?? null,
      media: mediaRows.map((m) => ({ id: m.id, url: m.url, alt: m.alt, position: m.position, kind: m.kind, mimeType: m.mimeType,
        previewUrl: m.previewUrl, previewWidth: m.previewWidth, previewHeight: m.previewHeight, sources: storedSources(m.sources) })),
      collections: colRows,
      options,
      variants: vs.map(({ legacyId, priceMinor, compareAtMinor, costMinor, createdAt, updatedAt, ...v }) => {
        const selectedOptions = linkRows
          .filter((l) => l.variantId === v.id)
          .map((l) => ({ opt: optById.get(l.optionId), val: valById.get(l.optionValueId) }))
          .filter((x): x is { opt: NonNullable<typeof x.opt>; val: NonNullable<typeof x.val> } => Boolean(x.opt && x.val))
          .sort((a, b) => a.opt.position - b.opt.position)
          .map((x) => ({ name: x.opt.name, value: x.val.name }));
        return {
          ...v,
          createdAt: new Date(createdAt),
          updatedAt: new Date(updatedAt),
          legacyId,
          selectedOptions,
          ...stockFields(stockOf.get(v.id)),
          inventoryLevels: levelsByVariant.get(v.id) ?? [],
          priceMinor,
          compareAtMinor,
          costMinor,
        };
      }),
    };
  }));

  app.get(`${org}/inventory`, read(async (db, orgId, c) => {
    const { limit, after: cursor } = pageArgs(c);
    const rows = await db.select({ id: variants.id, productId: variants.productId, productTitle: products.title, sku: variants.sku, title: variants.title, tracked: variants.inventoryTracked, ...stockTotals, version: variants.version })
      .from(variants).innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
      .leftJoin(inventoryLevels, and(eq(inventoryLevels.orgId, variants.orgId), eq(inventoryLevels.variantId, variants.id)))
      .where(and(eq(variants.orgId, orgId), cursor ? gt(variants.id, cursor) : undefined, inventoryFilters((key) => c.req.query(key)), c.req.query("stocked") === "true" ? isNotNull(inventoryLevels.variantId) : undefined))
      .groupBy(variants.orgId, variants.id, products.orgId, products.id).orderBy(asc(variants.id)).limit(limit + 1);
    const { items, pageInfo } = pageOf(rows, limit);
    return { inventory: items.map((r) => ({ variantId: r.id, productId: r.productId, productTitle: r.productTitle, variantTitle: r.title, title: r.title, sku: r.sku, tracked: r.tracked, onHand: r.onHand, committed: r.committed, reserved: r.reserved, available: availableOf(r)!, version: r.version })), pageInfo };
  }));

  app.get(`${org}/customers`, read((db, orgId, c) => withReadOnlyOrgTx(db, orgId, async () => {
    // The importer's lookup: one customer by email (null when there is none).
    const email = c.req.query("email");
    const canReadPii = mayReadPersonalData(credentialOf(c));
    if (email !== undefined) {
      if (!email) throw new WriteError(400, "email is required");
      // A reader without the customer_pii scope is told there is no such customer, whoever it is: the answer would confirm an address (the same rule as GraphQL's email filter).
      return { customer: canReadPii ? await readCustomerByEmail(db, orgId, email) : null };
    }
    const { limit, after: cursor } = pageArgs(c);
    const rawIds = c.req.query("ids");
    const ids = rawIds ? rawIds.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    if (ids && ids.length > 100) throw new WriteError(400, "Select at most 100 customers");
    const selection = ids?.map((id) => uuid(id, "ids"));
    const rows = await db.select().from(customers).where(and(
      eq(customers.orgId, orgId),
      selection ? inArray(customers.id, selection) : undefined,
      cursor ? gt(customers.id, cursor) : undefined,
      customerFilters((key) => c.req.query(key), canReadPii),
    )).orderBy(asc(customers.id)).limit(selection ? selection.length : limit + 1);
    const { items, pageInfo } = selection ? { items: rows, pageInfo: { nextCursor: null } } : pageOf(rows, limit);
    const itemIds = items.filter((r) => !r.redactedAt).map((r) => r.id);
    const wantStats = c.req.query("includeStats") === "true";
    const wantDefaultAddresses = c.req.query("includeDefaultAddress") === "true" && canReadPii && itemIds.length > 0;
    const [totals, defaultAddresses] = await Promise.all([
      wantStats ? customerTotals(db, orgId, itemIds) : Promise.resolve(null),
      wantDefaultAddresses
        ? db.selectDistinctOn([customerAddresses.customerId], {
            customerId: customerAddresses.customerId,
            city: customerAddresses.city,
            provinceCode: customerAddresses.zoneCode,
            countryCode: customerAddresses.countryCode,
          }).from(customerAddresses)
            .where(and(eq(customerAddresses.orgId, orgId), inArray(customerAddresses.customerId, itemIds)))
            .orderBy(customerAddresses.customerId, desc(customerAddresses.isDefault), asc(customerAddresses.createdAt), asc(customerAddresses.id))
            .then((addrRows) => new Map(addrRows.map(({ customerId, ...a }) => [customerId, a])))
        : Promise.resolve(null),
    ]);
    const includePhone = Boolean(selection) || c.req.query("includePhone") === "true";
    return {
      customers: items.map((r) => r.redactedAt
        ? { id: r.id, redacted: true, redactedAt: r.redactedAt }
        : {
            id: r.id, email: r.email, firstName: r.firstName, lastName: r.lastName,
            ...(includePhone && canReadPii ? { phone: r.phone } : {}),
            tags: r.tags, note: r.note, taxExempt: r.taxExempt, acceptsMarketing: r.acceptsMarketing, marketingConsentSource: r.marketingConsentSource, createdAt: r.createdAt, version: r.version,
            ...(totals && (totals.get(r.id) ?? { ordersCount: 0, totalSpentMinor: "0" })),
            ...(defaultAddresses ? { defaultAddress: defaultAddresses.get(r.id) ?? null } : {}),
          }),
      pageInfo,
    };
  })));

  // One customer: what the list shows, plus phone, saved addresses (Shopify's `addresses` and `defaultAddress`), the state of email marketing in
  // Shopify's EmailMarketingConsentState and the privacy requests made for them. A redacted customer has no personal fields. Orders are found with
  // GET /orders?email=, subscriptions with GET /subscription-contracts?customerId=. Registered after the CSV export, so `export.csv` is not read as an id.
  app.get(`${org}/customers/:customerId`, readPage(async (db, orgId, c) => {
    const id = kit.id(c, "customerId");
    const [r] = await db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, id)));
    if (!r) throw new WriteError(404, "Customer not found");
    if (r.redactedAt) return { id: r.id, legacyResourceId: String(r.legacyId), redacted: true, redactedAt: r.redactedAt, version: r.version };
    type CustomerChildren = {
      addresses: {
        id: string; legacyResourceId: string; firstName: string | null; lastName: string | null; company: string | null;
        address1: string; address2: string | null; city: string | null; provinceCode: string | null;
        countryCode: string; zip: string | null; phone: string | null; isDefault: boolean;
      }[];
      privacyRequests: {
        id: string; kind: string; requestedBy: string; reason: string | null; requestedAt: string; completedAt: string | null;
      }[];
      paymentMethods: {
        id: string; paymentProvider: string | null; brand: string | null; last4: string | null;
        expMonth: number | null; expYear: number | null; cardholderName: string | null;
        revokedAt: string | null; createdAt: string;
      }[];
    };
    const { rows: [children] } = await db.execute<CustomerChildren>(sql`
      select
        coalesce((
          select json_agg(json_build_object(
            'id', a.id, 'legacyResourceId', a.legacy_id::text,
            'firstName', a.first_name, 'lastName', a.last_name, 'company', a.company,
            'address1', a.address1, 'address2', a.address2, 'city', a.city,
            'provinceCode', a.zone_code, 'countryCode', a.country_code,
            'zip', a.zip, 'phone', a.phone, 'isDefault', a.is_default
          ) order by a.created_at asc, a.legacy_id asc)
          from base.cm__customer_addresses a
          where a.org_id = ${orgId} and a.customer_id = ${id}
        ), '[]'::json) as addresses,
        coalesce((
          select json_agg(json_build_object(
            'id', pr.id, 'kind', pr.kind, 'requestedBy', pr.requested_by,
            'reason', pr.reason, 'requestedAt', pr.requested_at, 'completedAt', pr.completed_at
          ) order by pr.requested_at desc, pr.id desc)
          from base.cm__privacy_requests pr
          where pr.org_id = ${orgId} and pr.customer_id = ${id}
        ), '[]'::json) as "privacyRequests",
        coalesce((
          select json_agg(json_build_object(
            'id', pm.id, 'paymentProvider', pm.payment_provider,
            'brand', pm.brand, 'last4', pm.last4, 'expMonth', pm.exp_month, 'expYear', pm.exp_year,
            'cardholderName', pm.cardholder_name, 'revokedAt', pm.revoked_at, 'createdAt', pm.created_at
          ) order by pm.created_at desc, pm.id desc)
          from base.cm__customer_payment_methods pm
          where pm.org_id = ${orgId} and pm.customer_id = ${id}
        ), '[]'::json) as "paymentMethods"
    `);
    const addresses = children.addresses;
    const requests = children.privacyRequests;
    const cards = children.paymentMethods;
    return {
      id: r.id, legacyResourceId: String(r.legacyId), admin_graphql_api_id: gid("Customer", r.legacyId), email: r.email, firstName: r.firstName, lastName: r.lastName, phone: r.phone, note: r.note, tags: r.tags,
      verifiedEmail: r.emailVerifiedAt !== null, acceptsMarketing: r.acceptsMarketing,
      locale: r.locale, smsMarketingConsent: smsConsentView(r), taxExemptions: r.taxExemptions, state: accountState(r), accountInvitedAt: r.accountInvitedAt, taxExempt: r.taxExempt,
      emailMarketingConsent: { marketingState: r.acceptsMarketing ? "SUBSCRIBED" : "NOT_SUBSCRIBED", consentUpdatedAt: r.marketingConsentAt, source: r.marketingConsentSource },
      defaultAddress: addresses.find((a) => a.isDefault) ?? null, addresses,
      paymentMethods: cards.map((pm) => ({
        id: pm.id,
        provider: pm.paymentProvider ?? "stripe",
        brand: pm.brand,
        last4: pm.last4,
        expMonth: pm.expMonth,
        expYear: pm.expYear,
        cardholderName: pm.cardholderName,
        revokedAt: pm.revokedAt ? new Date(pm.revokedAt).toISOString() : null,
        createdAt: new Date(pm.createdAt).toISOString(),
      })),
      privacyRequests: requests.map((q) => ({ id: q.id, kind: q.kind, requestedBy: q.requestedBy, reason: q.reason, requestedAt: new Date(q.requestedAt), completedAt: q.completedAt ? new Date(q.completedAt) : null })),
      createdAt: r.createdAt, updatedAt: r.updatedAt, version: r.version,
    };
  }));

  // `type` is Shopify's ShopPolicyType and `id` its gid, so a caller that writes with shopPolicyUpdate's input reads back the names it wrote with.
  app.get(`${org}/policies`, read(async (db, orgId) => ({
    policies: (await db.select({ kind: shopPolicies.kind, legacyId: shopPolicies.legacyId, title: shopPolicies.title, handle: shopPolicies.handle, bodyHtml: shopPolicies.bodyHtml, version: shopPolicies.version }).from(shopPolicies).where(eq(shopPolicies.orgId, orgId)).orderBy(asc(shopPolicies.kind)))
      .map(({ legacyId, ...p }) => {
        const type = Object.entries(POLICY_TYPES).find(([, def]) => def.kind === p.kind)?.[0] ?? null;
        return { ...p, type, id: p.kind === "subscription" ? null : gid("ShopPolicy", legacyId) };
      }),
  })));
}
