// Renderers of the catalog family (src/events/shopify/render.ts): products, collections, inventory levels and locations as Shopify's REST webhook
// payloads. The outbox rows stay Archway's own and partial (src/admin/events.ts); a renderer reads the resource the row names, by the numeric legacy
// id the row carries (locations have only a uuid, so their id is derivedLegacyId as in the GraphQL API), and writes it with the keys of
// the topic's sample (samples.ts). catalog.contract.test.ts compares the two through real writes.
//
// Numeric ids are Number(...) of the legacy id; the shop allocates those, so they are small. A derived id (locations, from derivedLegacyId) is a
// 63-bit number and goes out with its exact digits (exactId), so a receiver that reads integers exactly gets the id the GraphQL API shows.
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { bundleComponents, collections, inventoryLevels, locations, media, metafieldDefinitions, metaobjectDefinitions, metaobjects, productOptions, productOptionValues, products, shops, taxonomyCategories, variantOptionValues, variants } from "../../db/schema.ts";
import { derivedLegacyId, inventoryLevelGid } from "../../admin-graphql/gids.ts";
import { decimal, gid, iso } from "../../format.ts";
import { registerRenderers, ResourceGone, withMetafields } from "./render.ts";
import type { RenderContext, Renderer } from "./render.ts";

/** A numeric id as JSON: a number when a double holds it, else its exact digits as raw JSON (the body is written by JSON.stringify, which prints them as is). */
const exactId = (digits: string): number => (Number.isSafeInteger(Number(digits)) ? Number(digits) : ((JSON as unknown as { rawJSON(text: string): object }).rawJSON(digits) as unknown as number));
const when = (d: Date | null): string | null => (d ? iso(d) : null);
/** What a row that is no longer there means for a delivery: the render fails, is retried and is reported (src/events/webhooks.ts). */
const missing = (what: string, id: unknown): never => { throw new ResourceGone(`${what} ${String(id)} no longer exists, so its webhook cannot be rendered`); };
const legacyOf = (payload: Record<string, unknown>) => BigInt(payload.id as number | string);

// ---- products -----------------------------------------------------------------------------------

/** A product's category as Shopify's REST payload names it: the taxonomy node and its path from the root. */
async function categoryOf(ctx: RenderContext, id: string | null) {
  if (!id) return null;
  const path: { id: string; name: string }[] = [];
  for (let at: string | null = id; at && path.length < 12;) {
    const [node] = await ctx.db.select().from(taxonomyCategories).where(and(eq(taxonomyCategories.orgId, ctx.orgId), eq(taxonomyCategories.id, at)));
    if (!node) break;
    path.unshift({ id: node.id, name: node.name });
    at = node.parentId;
  }
  const leaf = path.at(-1);
  if (!leaf || leaf.id !== id) return null;
  return { admin_graphql_api_id: gid("TaxonomyCategory", leaf.id), name: leaf.name, full_name: path.map((n) => n.name).join(" > ") };
}

const productResource: Renderer = async (ctx, payload) => {
  const { db, orgId } = ctx;
  const [p] = await db.select().from(products).where(and(eq(products.orgId, orgId), eq(products.legacyId, legacyOf(payload))));
  if (!p) return missing("product", payload.id);
  const vs = await db.select().from(variants).where(and(eq(variants.orgId, orgId), eq(variants.productId, p.id))).orderBy(asc(variants.position), asc(variants.legacyId));
  const vids = vs.map((v) => v.id);
  const opts = await db.select().from(productOptions).where(and(eq(productOptions.orgId, orgId), eq(productOptions.productId, p.id))).orderBy(asc(productOptions.position), asc(productOptions.legacyId));
  const optionValues = opts.length
    ? await db.select().from(productOptionValues).where(and(eq(productOptionValues.orgId, orgId), inArray(productOptionValues.optionId, opts.map((o) => o.id)))).orderBy(asc(productOptionValues.position), asc(productOptionValues.legacyId))
    : [];
  const chosen = vids.length
    ? await db.select({ variantId: variantOptionValues.variantId, optionId: variantOptionValues.optionId, name: productOptionValues.name }).from(variantOptionValues)
      .innerJoin(productOptionValues, and(eq(productOptionValues.orgId, variantOptionValues.orgId), eq(productOptionValues.id, variantOptionValues.optionValueId)))
      .where(and(eq(variantOptionValues.orgId, orgId), inArray(variantOptionValues.variantId, vids)))
    : [];
  // Stock a shopper can buy: on hand less what is committed or reserved, over every location.
  const stock = vids.length
    ? await db.select({ variantId: inventoryLevels.variantId, available: sql<number>`coalesce(sum(${inventoryLevels.onHand} - ${inventoryLevels.committed} - ${inventoryLevels.reserved}), 0)::int` })
      .from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), inArray(inventoryLevels.variantId, vids))).groupBy(inventoryLevels.variantId)
    : [];
  const images = await db.select().from(media).where(and(eq(media.orgId, orgId), eq(media.productId, p.id), eq(media.kind, "image"))).orderBy(asc(media.position), asc(media.legacyId));
  const components = vids.length
    ? await db.select({ n: sql<number>`count(*)::int` }).from(bundleComponents).where(and(eq(bundleComponents.orgId, orgId), inArray(bundleComponents.bundleVariantId, vids)))
    : [{ n: 0 }];
  const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));

  const productId = Number(p.legacyId);
  // GraphQL gives a product's variants and images the product's own timestamps (src/admin-graphql/queries.ts), and so do these: neither table keeps its own.
  const createdAt = iso(p.createdAt);
  const updatedAt = iso(p.updatedAt);
  const imageIdOf = (m: { imageLegacyId: bigint | null; legacyId: bigint }) => Number(m.imageLegacyId ?? m.legacyId);
  const imageByMedia = new Map(images.map((m) => [m.id, imageIdOf(m)]));

  const variantResources = vs.map((v, i) => {
    const values = opts.map((o) => chosen.find((c) => c.variantId === v.id && c.optionId === o.id)?.name ?? null);
    const available = stock.find((s) => s.variantId === v.id)?.available ?? 0;
    return {
      admin_graphql_api_id: gid("ProductVariant", v.legacyId),
      barcode: v.barcode,
      compare_at_price: v.compareAtMinor === null ? null : decimal(v.compareAtMinor, v.currency || shop.currency),
      created_at: createdAt,
      id: Number(v.legacyId),
      inventory_policy: v.inventoryPolicy,
      position: i + 1,
      price: decimal(v.priceMinor, v.currency || shop.currency),
      product_id: productId,
      sku: v.sku,
      taxable: v.taxable,
      title: v.title,
      updated_at: updatedAt,
      option1: values[0] ?? null,
      option2: values[1] ?? null,
      option3: values[2] ?? null,
      image_id: v.mediaId ? (imageByMedia.get(v.mediaId) ?? null) : null,
      // A variant is its own inventory item: the inventory_levels topics and the GraphQL InventoryLevel id use the variant's legacy id.
      inventory_item_id: Number(v.legacyId),
      inventory_quantity: available,
      // Archway keeps no history of the count a change started from, so the sample's "before" is the count now.
      old_inventory_quantity: available,
      // Shopify's list of barcodes of the variant has no element in the sample; the variant's own `barcode` above carries Archway's one.
      barcodes: [] as string[],
    };
  });

  const imageResources = images.map((m, i) => ({
    id: imageIdOf(m),
    alt: m.alt,
    position: i + 1,
    product_id: productId,
    created_at: createdAt,
    updated_at: updatedAt,
    admin_graphql_api_id: gid("ProductImage", m.imageLegacyId ?? m.legacyId),
    width: m.width,
    height: m.height,
    src: m.url,
    variant_ids: vs.filter((v) => v.mediaId === m.id).map((v) => Number(v.legacyId)),
  }));

  const rendered = {
    admin_graphql_api_id: gid("Product", p.legacyId),
    body_html: p.descriptionHtml,
    created_at: createdAt,
    handle: p.handle,
    id: productId,
    product_type: p.productType,
    published_at: when(p.publishedAt),
    // Archway has no theme templates; a product is sold on the one storefront.
    template_suffix: null,
    title: p.title,
    updated_at: updatedAt,
    vendor: p.vendor,
    status: p.status,
    published_scope: "web",
    tags: p.tags.join(", "),
    variants: variantResources,
    options: opts.map((o, i) => ({
      id: Number(o.legacyId), product_id: productId, name: o.name, position: i + 1,
      values: optionValues.filter((ov) => ov.optionId === o.id).map((ov) => ov.name),
    })),
    images: imageResources,
    image: imageResources[0] ?? null,
    // The sample has no element and the shape of one is not published; the images above are the product's pictures.
    media: [] as unknown[],
    variant_gids: variantResources.map((v) => ({ admin_graphql_api_id: v.admin_graphql_api_id, updated_at: p.updatedAt.toISOString() })),
    has_variants_that_requires_components: components[0].n > 0,
    category: await categoryOf(ctx, p.categoryId),
  };
  return withMetafields(ctx, rendered, { type: "PRODUCT", resource: "product", uuid: p.id, legacyId: productId });
};

/** A single variant for `variants/in_stock`, matching Shopify's REST ProductVariant shape. */
const variantInStockResource: Renderer = async (ctx, payload) => {
  const { db, orgId } = ctx;
  const [v] = await db.select().from(variants).where(and(eq(variants.orgId, orgId), eq(variants.legacyId, legacyOf(payload))));
  if (!v) return missing("variant", payload.id);
  const [p] = await db.select().from(products).where(and(eq(products.orgId, orgId), eq(products.id, v.productId)));
  if (!p) return missing("product", v.productId);
  const siblings = await db.select({ id: variants.id }).from(variants)
    .where(and(eq(variants.orgId, orgId), eq(variants.productId, p.id))).orderBy(asc(variants.position), asc(variants.legacyId));
  const position = Math.max(1, siblings.findIndex((row) => row.id === v.id) + 1);
  const opts = await db.select().from(productOptions).where(and(eq(productOptions.orgId, orgId), eq(productOptions.productId, p.id)))
    .orderBy(asc(productOptions.position), asc(productOptions.legacyId));
  const chosen = opts.length
    ? await db.select({ optionId: variantOptionValues.optionId, name: productOptionValues.name }).from(variantOptionValues)
      .innerJoin(productOptionValues, and(eq(productOptionValues.orgId, variantOptionValues.orgId), eq(productOptionValues.id, variantOptionValues.optionValueId)))
      .where(and(eq(variantOptionValues.orgId, orgId), eq(variantOptionValues.variantId, v.id)))
    : [];
  const [stock] = await db.select({
    available: sql<number>`coalesce(sum(${inventoryLevels.onHand} - ${inventoryLevels.committed} - ${inventoryLevels.reserved}), 0)::int`,
  }).from(inventoryLevels)
    .innerJoin(locations, and(eq(locations.orgId, inventoryLevels.orgId), eq(locations.id, inventoryLevels.locationId), eq(locations.active, true), eq(locations.fulfillsOnlineOrders, true)))
    .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, v.id)));
  const [img] = v.mediaId
    ? await db.select({ imageLegacyId: media.imageLegacyId, legacyId: media.legacyId }).from(media)
      .where(and(eq(media.orgId, orgId), eq(media.id, v.mediaId), eq(media.kind, "image")))
    : [];
  const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const values = opts.map((o) => chosen.find((c) => c.optionId === o.id)?.name ?? null);
  const available = stock?.available ?? 0;
  const oldQty = typeof payload.old_inventory_quantity === "number" ? payload.old_inventory_quantity : 0;
  const id = Number(v.legacyId);
  const imageLegacyId = img ? (img.imageLegacyId ?? img.legacyId) : null;
  const rendered = {
    admin_graphql_api_id: gid("ProductVariant", v.legacyId),
    barcode: v.barcode,
    compare_at_price: v.compareAtMinor === null ? null : decimal(v.compareAtMinor, v.currency || shop.currency),
    created_at: iso(p.createdAt),
    id,
    inventory_policy: v.inventoryPolicy,
    position,
    price: decimal(v.priceMinor, v.currency || shop.currency),
    product_id: Number(p.legacyId),
    sku: v.sku,
    taxable: v.taxable,
    title: v.title,
    updated_at: iso(p.updatedAt),
    option1: values[0] ?? null,
    option2: values[1] ?? null,
    option3: values[2] ?? null,
    image_id: imageLegacyId === null ? null : Number(imageLegacyId),
    inventory_item_id: id,
    inventory_quantity: available,
    old_inventory_quantity: oldQty,
    barcodes: [] as string[],
  };
  return withMetafields(ctx, rendered, { type: "PRODUCTVARIANT", resource: "variant", uuid: v.id, legacyId: id });
};

// ---- collections --------------------------------------------------------------------------------

/** Archway's sort orders as Shopify's REST `sort_order` names them (the GraphQL API maps the same five to its enum). */
const SORT_ORDER = { manual: "manual", best_selling: "best-selling", title: "alpha-asc", price: "price-asc", created: "created-desc" } as const;

const collectionResource: Renderer = async (ctx, payload) => {
  const [c] = await ctx.db.select().from(collections).where(and(eq(collections.orgId, ctx.orgId), eq(collections.legacyId, legacyOf(payload))));
  if (!c) return missing("collection", payload.id);
  const id = Number(c.legacyId);
  const rendered = {
    id,
    handle: c.handle,
    title: c.title,
    updated_at: iso(c.updatedAt),
    body_html: c.descriptionHtml,
    // A collection with no publish date is on sale from the moment it was made.
    published_at: iso(c.publishedAt ?? c.createdAt),
    sort_order: SORT_ORDER[c.sortOrder] ?? "manual",
    template_suffix: null,
    published_scope: "web",
    admin_graphql_api_id: gid("Collection", c.legacyId),
  };
  return withMetafields(ctx, rendered, { type: "COLLECTION", resource: "collection", uuid: c.id, legacyId: id });
};

// ---- inventory levels -----------------------------------------------------------------------------

/** The row is the level's final state (src/inventory/ledger.ts queueLevelEvents), so nothing is read. */
const inventoryLevelUpdate: Renderer = async (_ctx, payload) => {
  const item = BigInt(payload.variant_id as number | string);
  const location = String(payload.location_id);
  return {
    inventory_item_id: Number(item),
    location_id: exactId(derivedLegacyId(location)),
    available: Number(payload.available),
    updated_at: iso(new Date(payload.updated_at as string)),
    admin_graphql_api_id: inventoryLevelGid(location, item),
  };
};

// ---- locations ----------------------------------------------------------------------------------

let regionNames: Intl.DisplayNames | undefined;
const getRegionNames = () => (regionNames ??= new Intl.DisplayNames(["en"], { type: "region" }));
const countryName = (code: string | null): string | null => {
  if (!code) return null;
  try { return getRegionNames().of(code.toUpperCase()) ?? null; } catch { return null; }
};

const locationResource: Renderer = async (ctx, payload) => {
  const [l] = await ctx.db.select().from(locations).where(and(eq(locations.orgId, ctx.orgId), eq(locations.id, String(payload.id))));
  if (!l) return missing("location", payload.id);
  const addr = l.address ?? {};
  const countryCode = (addr.countryCode ?? addr.country ?? null)?.toUpperCase() ?? null;
  const id = exactId(derivedLegacyId(l.id));
  const rendered = {
    id,
    name: l.name,
    address1: addr.address1 ?? null,
    address2: addr.address2 ?? null,
    city: addr.city ?? null,
    zip: addr.zip ?? null,
    // Archway keeps no province name, only its code (province_code), so `province` is null unless an import stored one.
    province: addr.province ?? null,
    country: countryCode,
    phone: addr.phone ?? null,
    // Locations keep no timestamps: the event's time is when it changed, and when it was made for a new one.
    created_at: ctx.topic === "locations/create" ? iso(ctx.at) : null,
    updated_at: iso(ctx.at),
    country_code: countryCode,
    country_name: countryName(countryCode),
    province_code: addr.provinceCode ?? null,
    // `legacy` is true for a location Shopify made for a fulfilment service.
    legacy: false,
    active: l.active,
    admin_graphql_api_id: gid("Location", l.id),
  };
  return withMetafields(ctx, rendered, { type: "LOCATION", resource: "location", uuid: l.id, legacyId: id });
};

// ---- deletions ----------------------------------------------------------------------------------

/** Shopify's products/delete is the id alone; the row is gone (or no longer on sale), so the outbox row is all there is. */
const productDelete: Renderer = async (_ctx, payload) => ({ id: Number(payload.id) });
const collectionDelete: Renderer = async (_ctx, payload) => ({
  id: Number(payload.id), published_scope: "web", admin_graphql_api_id: gid("Collection", legacyOf(payload)),
});

// ---- metafield definitions and metaobjects ----------------------------------------------------------

/** Shopify's name for the owner of a metafield definition (the REST payload spells it as the resource's class). */
const OWNER_TYPE = { PRODUCT: "Product", PRODUCTVARIANT: "ProductVariant", COLLECTION: "Collection", PAGE: "Page", ARTICLE: "Article", BLOG: "Blog", SHOP: "Shop", LOCATION: "Location", ORDER: "Order", CUSTOMER: "Customer", MARKET: "Market" } as const;

/** The class Shopify names a metafield type by in a delete payload: `single_line_text_field` is `ShopifyMetafields::Types::SingleLineTextFieldType` (the sample's one case; the other types, `list.*` among them, follow the same pattern as a guess). */
const typeClass = (type: string) => `ShopifyMetafields::Types::${type.split(/[._]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("")}Type`;

const metafieldDefinitionResource: Renderer = async (ctx, payload) => {
  const [d] = await ctx.db.select().from(metafieldDefinitions).where(and(eq(metafieldDefinitions.orgId, ctx.orgId), eq(metafieldDefinitions.legacyId, legacyOf(payload))));
  if (!d) return missing("metafield definition", payload.id);
  return {
    id: Number(d.legacyId),
    // Shopify's numeric id of the shop; Archway's shops are told apart by the address a delivery goes out from.
    shop_id: null,
    namespace: d.namespace,
    key: d.key,
    name: d.name,
    description: d.description,
    owner_type: OWNER_TYPE[d.ownerType],
    deleting: false,
    type_name: d.type,
    // Shopify's `options` has no element in the sample; Archway's validations are not sent in a shape Shopify documents.
    options: [] as unknown[],
    // These merchant definitions have no owning app.
    api_client_id: null,
    created_at: iso(d.createdAt),
    updated_at: iso(d.updatedAt),
    validation_status: "all_valid",
    pinned_position: d.pinnedPosition ?? 0,
    standard_template_id: d.standardTemplateId === null ? null : Number(d.standardTemplateId),
    merchant_writeable: null,
    storefront_readable: d.storefrontAccess,
    customer_access: null,
    namespace_owner_api_client_id: null,
    unique_values: d.uniqueValues,
    smart_collection_condition: false,
    option_linkable: false,
    admin_filterable: false,
    admin_filterable_status: null,
    app_config_managed: false,
    access_only: false,
    admin_filter_status: "not_filterable",
    use_as_collection_condition: false,
  };
};

/** The definition is gone, so the outbox row (its id, owner, namespace, key and type) is what there is. */
const metafieldDefinitionDelete: Renderer = async (_ctx, payload) => ({
  id: gid("MetafieldDefinition", legacyOf(payload)), type: typeClass(String(payload.type)), created_by_app_id: null,
});

const metaobjectResource: Renderer = async (ctx, payload) => {
  const [o] = await ctx.db.select().from(metaobjects).where(and(eq(metaobjects.orgId, ctx.orgId), eq(metaobjects.legacyId, BigInt(String(payload.id).replace(/^.*\//, "")))));
  if (!o) return missing("metaobject", payload.id);
  const [def] = await ctx.db.select().from(metaobjectDefinitions).where(and(eq(metaobjectDefinitions.orgId, ctx.orgId), eq(metaobjectDefinitions.id, o.definitionId)));
  return {
    type: def.type,
    handle: o.handle,
    created_at: iso(o.createdAt),
    updated_at: iso(o.updatedAt),
    display_name: (def.displayNameKey ? o.fields[def.displayNameKey] : undefined) ?? o.handle,
    id: gid("Metaobject", o.legacyId),
    definition_id: gid("MetaobjectDefinition", def.legacyId),
    fields: o.fields,
    // Archway does not record which staff member or app made a metaobject.
    created_by_staff_id: null,
    created_by_app_id: null,
    capabilities: { publishable: { status: o.status } },
  };
};

const metaobjectDelete: Renderer = async (_ctx, payload) => ({ id: payload.id, type: payload.type, handle: payload.handle, created_by_app_id: null });

registerRenderers({
  "products/create": productResource,
  "products/update": productResource,
  "products/delete": productDelete,
  "variants/in_stock": variantInStockResource,
  "collections/create": collectionResource,
  "collections/update": collectionResource,
  "collections/delete": collectionDelete,
  "inventory_levels/update": inventoryLevelUpdate,
  "markets_backup_region/update": async (_ctx, payload) => ({
    admin_graphql_api_id: payload.admin_graphql_api_id,
    code: payload.code,
  }),
  "locations/create": locationResource,
  "locations/update": locationResource,
  "locations/deactivate": locationResource,
  "metafield_definitions/create": metafieldDefinitionResource,
  "metafield_definitions/update": metafieldDefinitionResource,
  "metafield_definitions/delete": metafieldDefinitionDelete,
  "metaobjects/create": metaobjectResource,
  "metaobjects/update": metaobjectResource,
  "metaobjects/delete": metaobjectDelete,
});
