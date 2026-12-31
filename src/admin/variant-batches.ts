// One governed request per batch. Snapshot the complete membership because both removing
// the standalone variant and moving a subset depend on variants the caller did not name.
import { and, asc, eq, sql } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { media, productOptions, products, shops, variants } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import { lockProduct, requireVersion } from "./catalog.ts";
import { object, readers, userError, uuid, variantInput, WriteError } from "./input.ts";
import { assertVariantVersions, removeUnreferenced, variantMembers } from "./remove-unreferenced.ts";
import type { Member } from "./remove-unreferenced.ts";
import { insertVariant, touchProduct } from "./variants.ts";

const { int32, list, fields, nonempty, optional } = readers;
const MAX_VARIANTS = 2048;
const MAX_BATCH = 250;

export function productMediaRows(db: Queryable, orgId: string, productId: string) {
  return db.select({ id: media.id, legacyId: media.legacyId, kind: media.kind, position: media.position })
    .from(media).where(and(eq(media.orgId, orgId), eq(media.productId, productId)))
    .orderBy(asc(media.position), asc(media.id));
}

export async function lockedBatch(tx: Tx, orgId: string, params: Params) {
  const productId = uuid(params.productId, "productId");
  const product = await lockProduct(tx, orgId, productId);
  requireVersion(int32(params.expectedVersion, "expectedVersion"), product.version);
  const rows = await variantMembers(tx, orgId, productId).for("update");
  assertVariantVersions(rows, params.variantVersions);
  const [child] = await tx.select({ id: products.id }).from(products)
    .where(and(eq(products.orgId, orgId), eq(products.combinedListingParentId, productId))).limit(1);
  if (product.combinedListingParentId || child) {
    throw userError(400, ["productId"], "Bulk editing variants of combined listings is unsupported", "UNSUPPORTED_COMBINED_LISTING_PARENT_OPERATION");
  }
  return { productId, rows, body: object(params.body, "body") };
}

export function checkBatchSize(count: number, field: string) {
  if (count < 1 || count > MAX_BATCH) throw userError(400, [field], `Supply 1 to ${MAX_BATCH} entries`, "INVALID_INPUT");
}

export async function bulkCreateVariants(tx: Tx, orgId: string, params: Params) {
  const { productId, rows, body } = await lockedBatch(tx, orgId, params);
  const { replaceId, currency, items } = fields(body, {
    replaceId: optional(uuid), currency: nonempty,
    items: list((item, path) => {
      const { mediaKind, ...patch } = object(item, path);
      return { ...variantInput(patch, { prefix: path }), mediaKind };
    }),
  });
  checkBatchSize(items.length, "variants");
  if (rows.length + items.length - (replaceId ? 1 : 0) > MAX_VARIANTS) {
    throw new WriteError(400, `A product cannot have more than ${MAX_VARIANTS} variants`);
  }
  const [shop] = await tx.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId)).for("share");
  if (shop?.currency.trim() !== currency) throw new WriteError(409, "Shop currency has changed");
  // The media editor can change an asset's kind without bumping the product version.
  if (items.some((item) => item.mediaId)) {
    const assets = await productMediaRows(tx, orgId, productId).for("share");
    const kinds = new Map(assets.map((m) => [m.id, m.kind]));
    for (const [i, item] of items.entries()) {
      if (item.mediaId && (!kinds.has(item.mediaId) || kinds.get(item.mediaId) !== item.mediaKind)) {
        throw userError(409, ["variants", i, "mediaId"], "Product media changed", "MUST_BE_FOR_THIS_PRODUCT");
      }
    }
  }
  if (replaceId) {
    if (rows.length !== 1 || rows[0].id !== replaceId) throw new WriteError(409, "Standalone variant has changed");
    await removeUnreferenced(tx, orgId, productId, [replaceId]);
    if (rows[0].title === "Default Title") {
      const existing = await tx.select({ id: productOptions.id, name: productOptions.name }).from(productOptions)
        .where(and(eq(productOptions.orgId, orgId), eq(productOptions.productId, productId)));
      const incoming = items[0]?.options ?? [];
      if (existing.length === 1 && existing[0].name === "Title" && (incoming.length !== 1 || incoming[0].name !== "Title")) {
        await tx.delete(productOptions).where(and(eq(productOptions.orgId, orgId), eq(productOptions.id, existing[0].id)));
      }
    }
  }
  const variantIds: string[] = [];
  for (const [i, item] of items.entries()) {
    if (!item.options?.length || item.options.length > 3) {
      throw userError(400, ["variants", i, "optionValues"], "Supply one value for each of up to three options", "NEED_TO_ADD_OPTION_VALUES");
    }
    const row = await insertVariant(tx, orgId, productId, item);
    variantIds.push(row.id);
  }
  await touchProduct(tx, orgId, productId);
  return { productId, variantIds };
}

async function saveOrder(tx: Tx, orgId: string, productId: string, ordered: Member[]) {
  const changes = ordered.flatMap(({ id, position }, i) => position === i + 1 ? [] : [sql`(${id}::uuid, ${i + 1}::int)`]);
  if (!changes.length) return;
  await tx.execute(sql`
    update ${variants} v set position = x.position, version = v.version + 1
    from (values ${sql.join(changes, sql`, `)}) as x(id, position)
    where v.org_id = ${orgId} and v.product_id = ${productId} and v.id = x.id
  `);
}

export async function bulkDeleteVariants(tx: Tx, orgId: string, params: Params) {
  const { productId, rows, body } = await lockedBatch(tx, orgId, params);
  const { ids } = fields(body, { ids: list(uuid) });
  checkBatchSize(ids.length, "variantsIds");
  const removed = new Set(ids);
  const keep = rows.filter((row) => !removed.has(row.id));
  if (removed.size !== ids.length || keep.length + ids.length !== rows.length) {
    throw userError(400, ["variantsIds"], "Supply distinct variants of this product", "AT_LEAST_ONE_VARIANT_DOES_NOT_BELONG_TO_THE_PRODUCT");
  }
  if (!keep.length) throw userError(400, ["variantsIds"], "Keep at least one variant", "CANNOT_DELETE_LAST_VARIANT");
  await removeUnreferenced(tx, orgId, productId, ids);
  await saveOrder(tx, orgId, productId, keep);
  await touchProduct(tx, orgId, productId);
  return { productId };
}

export function reorderedMembers(rows: Member[], positions: { id: string; position: number }[]) {
  checkBatchSize(positions.length, "positions");
  const byId = new Map(rows.map((row) => [row.id, row]));
  const moved = new Map<number, Member>();
  const seen = new Set<string>();
  for (const [i, { id, position }] of positions.entries()) {
    const found = byId.get(id);
    if (!found) throw userError(400, ["positions", i, "id"], "Variant does not belong to this product", "MISSING_VARIANT");
    if (seen.has(id)) throw userError(400, ["positions"], "Supply each variant only once", "DUPLICATED_VARIANT_ID");
    if (position < 1 || position > rows.length || moved.has(position)) {
      throw userError(400, ["positions", i, "position"], "Supply distinct positions starting at 1 within this product", "INVALID_POSITION");
    }
    seen.add(id);
    moved.set(position, found);
  }
  const rest = rows.filter((row) => !seen.has(row.id));
  let next = 0;
  return rows.map((_, i) => moved.get(i + 1) ?? rest[next++]);
}

export async function bulkReorderVariants(tx: Tx, orgId: string, params: Params) {
  const { productId, rows, body } = await lockedBatch(tx, orgId, params);
  const { positions } = fields(body, { positions: list((item, path) => fields(object(item, path), { id: uuid, position: int32 })) });
  const ordered = reorderedMembers(rows, positions);
  if (ordered.some((row, i) => row.position !== i + 1)) {
    await saveOrder(tx, orgId, productId, ordered);
    await touchProduct(tx, orgId, productId);
  }
  return { productId };
}
