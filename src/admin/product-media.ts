import { and, eq, sql } from "drizzle-orm";
import { applyMoves, reorderInput } from "../catalog/collection-reorder.ts";
import type { Tx } from "../db/client.ts";
import { media, products, variants } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import { lockProduct, requireVersion } from "./catalog.ts";
import { queueProduct } from "./events.ts";
import { object, readers, userError, uuid, WriteError } from "./input.ts";
import { checkBatchSize, lockedBatch, productMediaRows } from "./variant-batches.ts";

const { int32, list, fields, oneOf } = readers;
const kind = oneOf("image", "video", "external_video", "model_3d");

// Neither the importer nor a variant link changes product.version. Compare the media
// order or the affected links as well, after taking the same product lock as the importer.
async function publish(tx: Tx, orgId: string, id: string) {
  const [product] = await tx.update(products).set({ updatedAt: sql`now()` })
    .where(and(eq(products.orgId, orgId), eq(products.id, id))).returning();
  await queueProduct(tx, "products/update", product);
}

export async function reorderProductMedia(tx: Tx, orgId: string, params: Params) {
  const id = uuid(params.id, "id");
  const product = await lockProduct(tx, orgId, id);
  requireVersion(int32(params.expectedVersion, "expectedVersion"), product.version);
  const expected = list((entry, key) => fields(object(entry, key), { id: uuid, kind }))(params.media, "media");
  const rows = await productMediaRows(tx, orgId, id).for("update");
  if (rows.length !== expected.length || rows.some((r, i) => r.id !== expected[i].id || r.kind !== expected[i].kind)) {
    throw new WriteError(409, "Product media have changed. Read the product again before reordering.");
  }
  const ids = rows.map(row => row.id);
  applyMoves(ids, reorderInput(object(params.body, "body"), "media"), "That media item does not belong to this product.");
  if (ids.some((item, index) => item !== rows[index].id)) {
    await tx.execute(sql`
      update ${media} m set position = (o.ordinality - 1)::int
      from unnest(${sql.param(ids)}::uuid[]) with ordinality as o(id, ordinality)
      where m.org_id = ${orgId} and m.product_id = ${id} and m.id = o.id and m.position <> o.ordinality - 1
    `);
    await publish(tx, orgId, id);
  }
  return { id };
}

export function changeVariantMedia(append: boolean) {
  return async (tx: Tx, orgId: string, params: Params) => {
    const { productId, rows, body } = await lockedBatch(tx, orgId, params);
    const { links } = fields(body, {
      links: list((link, key) => fields(object(link, key), { variantId: uuid, mediaId: uuid, kind })),
    });
    checkBatchSize(links.length, "variantMedia");
    const members = new Map(rows.map(row => [row.id, row]));
    const items = await productMediaRows(tx, orgId, productId).for("update");
    const byId = new Map(items.map(item => [item.id, item.kind]));
    const seen = new Set<string>();
    for (const [i, link] of links.entries()) {
      const row = members.get(link.variantId);
      const path = ["variantMedia", i];
      if (!row) throw userError(400, [...path, "variantId"], "Variant not found on this product.", "PRODUCT_VARIANT_DOES_NOT_EXIST_ON_PRODUCT");
      if (seen.has(row.id)) throw userError(400, [...path, "variantId"], "Supply each variant once.", "PRODUCT_VARIANT_SPECIFIED_MULTIPLE_TIMES");
      seen.add(row.id);
      if (byId.get(link.mediaId) !== link.kind) throw userError(400, [...path, "mediaIds"], "Media not found on this product.", "MEDIA_DOES_NOT_EXIST_ON_PRODUCT");
      if (append && row.mediaId) throw userError(400, path, "Detach existing media from this variant first.", "PRODUCT_VARIANT_ALREADY_HAS_MEDIA");
      if (!append && row.mediaId !== link.mediaId) throw userError(400, path, "Media not attached to this variant.", "MEDIA_IS_NOT_ATTACHED_TO_VARIANT");
    }
    const values = links.map(link => sql`(${link.variantId}::uuid, ${append ? link.mediaId : null}::uuid)`);
    await tx.execute(sql`
      update ${variants} v set media_id = x.media_id, version = v.version + 1
      from (values ${sql.join(values, sql`, `)}) x(id, media_id)
      where v.org_id = ${orgId} and v.product_id = ${productId} and v.id = x.id
    `);
    await publish(tx, orgId, productId);
    return { productId, variantIds: [...seen] };
  };
}
