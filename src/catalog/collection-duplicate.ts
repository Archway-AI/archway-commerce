import { randomUUIDv7 } from "node:crypto";
import { and, eq, like, or, sql } from "drizzle-orm";
import { allocateLegacyIds, lockCollection, requireVersion, summary } from "../admin/catalog.ts";
import { copyableMetafields } from "../admin/duplicate.ts";
import { queueEvent } from "../admin/events.ts";
import { userError } from "../admin/input.ts";
import { channelDirectory, setResourceChannels } from "../channels/channels.ts";
import { slugify } from "../content/common.ts";
import type { Tx } from "../db/client.ts";
import { collections, metafields } from "../db/schema.ts";
import { duplicatePublications } from "./duplicate-publications.ts";

export function collectionDuplicateInput(body: Record<string, unknown>) {
  const { newTitle, copyPublications = true } = body;
  if (typeof newTitle !== "string" || !newTitle.trim()) throw userError(400, ["input", "newTitle"], "Give a title.", "BLANK");
  if (newTitle.length > 255) throw userError(400, ["input", "newTitle"], "Give a title of at most 255 characters.", "TOO_LONG");
  if (newTitle.includes("\0")) throw userError(400, ["input", "newTitle"], "Invalid title.", "INVALID");
  if (typeof copyPublications !== "boolean") throw userError(400, ["input", "copyPublications"], "Expected true or false.", "INVALID");
  return { newTitle: newTitle.trim(), copyPublications, publicationDigest: typeof body.publicationDigest === "string" ? body.publicationDigest : undefined };
}

export async function duplicateCollection(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof collectionDuplicateInput>) {
  const source = await lockCollection(tx, orgId, id);
  requireVersion(expected, source.version);
  const entries = input.copyPublications
    ? (await duplicatePublications(tx, orgId, "collection", id, input.publicationDigest)).entries
    : (await channelDirectory(tx, orgId)).map(row => ({ channel: row.handle, published: false }));
  const fields = await tx.select().from(metafields).where(and(
    eq(metafields.orgId, orgId), eq(metafields.ownerType, "COLLECTION"), eq(metafields.ownerId, id), copyableMetafields(tx),
  )).orderBy(metafields.legacyId);
  const [legacyId, ...ids] = await allocateLegacyIds(tx, orgId, 1 + fields.length + (source.imageUrl ? 1 : 0));
  const base = slugify(input.newTitle);
  const taken = new Set((await tx.select({ handle: collections.handle }).from(collections).where(and(
    eq(collections.orgId, orgId), or(eq(collections.handle, base), like(collections.handle, `${base}-%`)),
  ))).map(row => row.handle));
  let handle = base;
  for (let n = 1; taken.has(handle); n++) handle = `${base}-${n}`;
  const [copy] = await tx.insert(collections).values({
    orgId, id: randomUUIDv7(), legacyId, handle, title: input.newTitle, description: source.description, descriptionHtml: source.descriptionHtml,
    imageLegacyId: source.imageUrl ? ids.pop() : null, imageUrl: source.imageUrl, imageAlt: source.imageAlt,
    imageWidth: source.imageWidth, imageHeight: source.imageHeight, seoTitle: source.seoTitle, seoDescription: source.seoDescription,
    ruleSet: source.ruleSet, sortOrder: source.sortOrder, publishedAt: source.publishedAt,
  }).returning();
  await tx.execute(sql`
    insert into base.cm__collection_products (org_id,collection_id,product_id,position)
    select org_id,${copy.id},product_id,position from base.cm__collection_products
    where org_id=${orgId} and collection_id=${id}`);
  if (fields.length) await tx.insert(metafields).values(fields.map((field, i) => ({
    orgId, id: randomUUIDv7(), legacyId: ids[i], ownerType: field.ownerType, ownerId: copy.id,
    namespace: field.namespace, key: field.key, type: field.type, value: field.value,
  })));
  await queueEvent(tx, orgId, "collections/create", "Collection", copy);
  if (entries.length) await setResourceChannels(tx, orgId, "collection", copy.id, entries);
  return summary(copy);
}
