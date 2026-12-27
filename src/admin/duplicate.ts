// productDuplicate: a copy of a product under a new title. The copy gets the product's own fields, its options and option values, its variants (SKUs, prices and
// settings kept, no stock: a variant with no inventory level has none anywhere), the non-unique metafields of the product and of each variant, and its media when
// `includeImages` is true. It does not get the original's collection membership, combined-listing parent or bundle parts, and no gift card record (those belong to orders).
// Everything runs in the caller's transaction; the shop row's legacy-id allocation serialises it with other catalog writes, so the handle it picks stays free.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, like, notExists, or, sql, type SQL } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { inventoryAdjustments, inventoryLevels, media, metafieldDefinitions, metafields, productOptions, productOptionValues, products, translations, variantOptionValues, variants } from "../db/schema.ts";
import { duplicatePublications } from "../catalog/duplicate-publications.ts";
import { setResourceChannels } from "../channels/channels.ts";
import { syncProducts } from "../catalog/smart-collections.ts";
import { lockMetafieldKeys } from "../content/data.ts";
import { allocateLegacyIds, lockProduct, productSearch, requireVersion } from "./catalog.ts";
import { queueProduct } from "./events.ts";
import { expectedVersion, userError } from "./input.ts";
import { assertVariantVersions } from "./remove-unreferenced.ts";

const STATUS = { ACTIVE: "active", ARCHIVED: "archived", DRAFT: "draft", UNLISTED: "unlisted" } as const;

export function duplicateInput(body: Record<string, unknown>) {
  const { newTitle, includeImages, includeTranslations, newStatus, copySku, copyBarcode, copyInventory } = body;
  if (typeof newTitle !== "string" || !newTitle.trim() || newTitle.length > 255 || newTitle.includes("\0")) throw userError(400, ["newTitle"], "Give a title of 1 to 255 characters.", "INVALID");
  if (includeImages !== undefined && typeof includeImages !== "boolean") throw userError(400, ["includeImages"], "Expected true or false.", "INVALID");
  if (includeTranslations !== undefined && typeof includeTranslations !== "boolean") throw userError(400, ["includeTranslations"], "Expected true or false.", "INVALID");
  if (copySku !== undefined && typeof copySku !== "boolean") throw userError(400, ["copySku"], "Expected true or false.", "INVALID");
  if (copyBarcode !== undefined && typeof copyBarcode !== "boolean") throw userError(400, ["copyBarcode"], "Expected true or false.", "INVALID");
  if (copyInventory !== undefined && typeof copyInventory !== "boolean") throw userError(400, ["copyInventory"], "Expected true or false.", "INVALID");
  if (newStatus !== undefined && !(typeof newStatus === "string" && Object.hasOwn(STATUS, newStatus))) throw userError(400, ["newStatus"], "Give ACTIVE, ARCHIVED, DRAFT or UNLISTED.", "INVALID");
  return {
    newTitle: newTitle.trim(),
    includeImages: includeImages === true,
    includeTranslations: includeTranslations === true,
    publicationDigest: typeof body.publicationDigest === "string" ? body.publicationDigest : undefined,
    variantVersions: body.variantVersions,
    expectedVersion: body.expectedVersion === undefined ? undefined : expectedVersion(body, undefined),
    copySku: copySku !== false,
    copyBarcode: copyBarcode !== false,
    copyInventory: copyInventory === true,
    status: STATUS[(newStatus as keyof typeof STATUS | undefined) ?? "DRAFT"],
  };
}

/** Lock the source keys before allocating IDs. A definition or its values can change while we wait. */
export async function copyableMetafields(tx: Tx, orgId: string, owners: SQL) {
  const scope = and(eq(metafields.orgId, orgId), owners);
  const candidates = await tx.select({
    id: metafields.id, ownerType: metafields.ownerType, namespace: metafields.namespace, key: metafields.key,
  }).from(metafields).where(scope);
  if (!candidates.length) return [];
  await lockMetafieldKeys(tx, orgId, candidates);

  const unique = tx.select({ id: metafieldDefinitions.id }).from(metafieldDefinitions).where(and(
    eq(metafieldDefinitions.orgId, metafields.orgId), eq(metafieldDefinitions.ownerType, metafields.ownerType),
    eq(metafieldDefinitions.namespace, metafields.namespace), eq(metafieldDefinitions.key, metafields.key), eq(metafieldDefinitions.uniqueValues, true),
  ));
  // Newly inserted rows may have keys outside the locked set.
  const ids = candidates.map(row => row.id);
  return tx.select().from(metafields).where(and(scope, sql`${metafields.id} = any(${sql.param(ids)}::uuid[])`, notExists(unique)))
    .orderBy(metafields.legacyId);
}

/** A handle from a title: lowercase letters and digits joined by hyphens, with accents dropped. */
const slug = (title: string) => title.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "product";

export async function duplicateProduct(tx: Tx, orgId: string, id: string, input: ReturnType<typeof duplicateInput>) {
  const source = await lockProduct(tx, orgId, id);
  if (input.expectedVersion !== undefined) requireVersion(input.expectedVersion, source.version);
  const visibility = await duplicatePublications(tx, orgId, "product", id, input.publicationDigest);
  const options = await tx.select().from(productOptions).where(and(eq(productOptions.orgId, orgId), eq(productOptions.productId, id))).orderBy(productOptions.position);
  const ownVariants = await tx.select().from(variants).where(and(eq(variants.orgId, orgId), eq(variants.productId, id))).orderBy(variants.position, variants.id).for("share");
  if (input.variantVersions !== undefined) assertVariantVersions(ownVariants, input.variantVersions);
  const pictures = input.includeImages ? await tx.select().from(media).where(and(eq(media.orgId, orgId), eq(media.productId, id))).orderBy(media.position, media.id) : [];
  const optionIds = options.map((o) => o.id), variantIds = ownVariants.map((v) => v.id);
  const values = optionIds.length ? await tx.select().from(productOptionValues).where(and(eq(productOptionValues.orgId, orgId), inArray(productOptionValues.optionId, optionIds))).orderBy(productOptionValues.position) : [];
  const links = variantIds.length && optionIds.length
    ? await tx.select().from(variantOptionValues).where(and(eq(variantOptionValues.orgId, orgId), inArray(variantOptionValues.variantId, variantIds), inArray(variantOptionValues.optionId, optionIds))) : [];
  const fields = await copyableMetafields(tx, orgId, or(
    and(eq(metafields.ownerType, "PRODUCT"), eq(metafields.ownerId, id)),
    variantIds.length ? and(eq(metafields.ownerType, "PRODUCTVARIANT"), inArray(metafields.ownerId, variantIds)) : undefined,
  )!);

  const legacy = await allocateLegacyIds(tx, orgId, 1 + options.length + values.length + ownVariants.length + pictures.length + fields.length);
  const nextLegacy = () => legacy.shift()!;
  const base = slug(input.newTitle);
  const taken = new Set((await tx.select({ handle: products.handle }).from(products).where(and(eq(products.orgId, orgId), or(eq(products.handle, base), like(products.handle, `${base}-%`))))).map((p) => p.handle));
  let handle = base;
  for (let n = 1; taken.has(handle); n++) handle = `${base}-${n}`;

  const [copy] = await tx.insert(products).values({
    orgId, id: randomUUIDv7(), legacyId: nextLegacy(), handle, title: input.newTitle, description: source.description, descriptionHtml: source.descriptionHtml, vendor: source.vendor,
    productType: source.productType, tags: source.tags, status: input.status, isGiftCard: source.isGiftCard, taxCode: source.taxCode, categoryId: source.categoryId, seoTitle: source.seoTitle, seoDescription: source.seoDescription,
    publishedAt: input.status === "active" || input.status === "unlisted"
      ? (source.publishedAt && source.publishedAt > new Date() ? source.publishedAt : sql`now()`) : null,
    search: productSearch({ title: input.newTitle, description: source.description, vendor: source.vendor, productType: source.productType, tags: source.tags }),
  }).returning();

  const mediaIds = new Map(pictures.map((m) => [m.id, randomUUIDv7()]));
  if (pictures.length) {
    await tx.insert(media).values(pictures.map((m) => ({
      orgId, id: mediaIds.get(m.id)!, legacyId: nextLegacy(), productId: copy.id, position: m.position, kind: m.kind, url: m.url, alt: m.alt, width: m.width, height: m.height, mimeType: m.mimeType,
      previewUrl: m.previewUrl, previewWidth: m.previewWidth, previewHeight: m.previewHeight, sources: m.sources,
    })));
  }
  const optionMap = new Map(options.map((o) => [o.id, randomUUIDv7()]));
  if (options.length) await tx.insert(productOptions).values(options.map((o) => ({ orgId, id: optionMap.get(o.id)!, legacyId: nextLegacy(), productId: copy.id, name: o.name, position: o.position })));
  const valueMap = new Map(values.map((v) => [v.id, randomUUIDv7()]));
  if (values.length) {
    await tx.insert(productOptionValues).values(values.map((v) => ({
      orgId, id: valueMap.get(v.id)!, legacyId: nextLegacy(), optionId: optionMap.get(v.optionId)!, name: v.name, position: v.position, swatchColor: v.swatchColor,
      swatchMediaId: v.swatchMediaId ? mediaIds.get(v.swatchMediaId) ?? null : null,
    })));
  }
  const variantMap = new Map(ownVariants.map((v) => [v.id, randomUUIDv7()]));
  if (ownVariants.length) {
    await tx.insert(variants).values(ownVariants.map((v) => ({
      orgId, id: variantMap.get(v.id)!, legacyId: nextLegacy(), productId: copy.id, title: v.title,
      sku: input.copySku ? v.sku : null,
      barcode: input.copyBarcode ? v.barcode : null,
      position: v.position, priceMinor: v.priceMinor,
      compareAtMinor: v.compareAtMinor, currency: v.currency, mediaId: v.mediaId ? mediaIds.get(v.mediaId) ?? null : null, taxable: v.taxable, requiresShipping: v.requiresShipping,
      weightGrams: v.weightGrams, inventoryPolicy: v.inventoryPolicy, inventoryTracked: v.inventoryTracked,
      lengthMm: v.lengthMm, widthMm: v.widthMm, heightMm: v.heightMm, hsCode: v.hsCode, countryOfOrigin: v.countryOfOrigin,
      provinceOfOrigin: v.provinceOfOrigin, countryHsCodes: v.countryHsCodes,
    })));
  }
  if (input.copyInventory && variantIds.length) {
    const levels = await tx.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), inArray(inventoryLevels.variantId, variantIds)));
    if (levels.length) {
      await tx.insert(inventoryLevels).values(levels.map((lvl) => ({
        orgId,
        variantId: variantMap.get(lvl.variantId)!,
        locationId: lvl.locationId,
        onHand: lvl.onHand,
        committed: 0,
        reserved: 0,
        allowOversell: lvl.allowOversell,
        incoming: 0,
        lowStockThreshold: lvl.lowStockThreshold,
        damaged: 0,
        qualityControl: 0,
        safetyStock: 0,
        otherUnavailable: 0,
      })));
      const nonzero = levels.filter((lvl) => lvl.onHand !== 0);
      if (nonzero.length) {
        await tx.insert(inventoryAdjustments).values(nonzero.map((lvl) => ({
          orgId,
          id: randomUUIDv7(),
          variantId: variantMap.get(lvl.variantId)!,
          locationId: lvl.locationId,
          onHandDelta: lvl.onHand,
          committedDelta: 0,
          reason: "correction" as const,
          refType: "product_duplicate",
          refId: copy.id,
          note: `Copied from ${source.title}`,
        })));
      }
    }
  }
  if (links.length) {
    await tx.insert(variantOptionValues).values(links.map((l) => ({
      orgId, variantId: variantMap.get(l.variantId)!, optionId: optionMap.get(l.optionId)!, optionValueId: valueMap.get(l.optionValueId)!,
    })));
  }
  if (fields.length) {
    await tx.insert(metafields).values(fields.map((m) => ({
      orgId, id: randomUUIDv7(), legacyId: nextLegacy(), ownerType: m.ownerType, ownerId: m.ownerType === "PRODUCT" ? copy.id : variantMap.get(m.ownerId)!,
      namespace: m.namespace, key: m.key, type: m.type, value: m.value,
    })));
  }

  if (input.includeTranslations) {
    // Keep each source digest. Translations of changed fields such as the new title remain visibly outdated.
    const localized = await tx.select().from(translations).where(and(eq(translations.orgId, orgId), or(
      and(eq(translations.resourceType, "product"), eq(translations.resourceId, id)),
      variantIds.length ? and(eq(translations.resourceType, "product_variant"), inArray(translations.resourceId, variantIds)) : undefined,
    )));
    if (localized.length) await tx.insert(translations).values(localized.map(row => ({
      orgId, id: randomUUIDv7(), resourceType: row.resourceType, resourceId: row.resourceType === "product" ? copy.id : variantMap.get(row.resourceId)!,
      key: row.key, locale: row.locale, marketId: row.marketId, value: row.value, sourceDigest: row.sourceDigest, outdated: row.outdated,
    })));
  }

  await queueProduct(tx, "products/create", copy);
  if (visibility.entries.length) await setResourceChannels(tx, orgId, "product", copy.id, visibility.entries);
  await syncProducts(tx, orgId, [copy.id]);
  return { newProduct: { id: copy.id, legacyId: Number(copy.legacyId), version: copy.version, handle: copy.handle, title: copy.title, status: copy.status }, userErrors: [] };
}
