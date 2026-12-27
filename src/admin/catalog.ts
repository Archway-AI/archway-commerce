// Catalog writes for the admin API: products, collections and pages. Each function runs inside the caller's
// transaction, takes a row lock on what it changes, compares the caller's expected version with the row's, bumps
// the version, and queues the storefront webhook rows (see events.ts).
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { slugify } from "../content/common.ts";
import { createRedirect } from "../content/redirects.ts";
import type { Tx } from "../db/client.ts";
import { allocateLegacyIdsInTx } from "../db/shop-counters.ts";
import { channelPublications, collectionProducts, collections, metafields, pages, products, translations } from "../db/schema.ts";
import { escapeHtml } from "../http/html.ts";
import { htmlToText } from "../format.ts";
import { syncProducts } from "../catalog/smart-collections.ts";
import { assertVariantVersions, removeUnreferenced, variantMembers } from "./remove-unreferenced.ts";
import { queueEvent, queueProduct } from "./events.ts";
import type { Product } from "./events.ts";
import { required, sanitizeRichText, UserError, WriteError } from "./input.ts";
import type { collectionInput, pageInput, productInput } from "./input.ts";

export function requireVersion(expected: number, actual: number) {
  if (expected !== actual) throw new WriteError(409, `Version conflict. The current version is ${actual}`);
}

export const summary = (row: { id: string; legacyId: bigint; version: number }) => ({ id: row.id, legacyId: Number(row.legacyId), version: row.version });

/** Takes `count` legacy ids (the numeric ids in gids) from the shop's counters (src/db/shop-counters.ts). The UPDATE holds the counter row until commit. */
export async function allocateLegacyIds(tx: Tx, orgId: string, count = 1): Promise<bigint[]> {
  const ids = await allocateLegacyIdsInTx(tx, orgId, count);
  if (!ids) throw new WriteError(404, "Shop not found");
  return ids;
}

export async function lockProduct(tx: Tx, orgId: string, id: string) {
  const [product] = await tx.select().from(products)
    .where(and(eq(products.orgId, orgId), eq(products.id, id))).for("no key update");
  if (!product) throw new WriteError(404, "Product not found");
  return product;
}

/** Plain text and HTML descriptions follow each other: set one and the other is derived. HTML is sanitized at the boundary. */
function descriptionFields({ description, descriptionHtml }: { description?: string; descriptionHtml?: string }) {
  const safeHtml = descriptionHtml === undefined ? undefined : sanitizeRichText(descriptionHtml, "description", "descriptionHtml");
  return {
    description: description ?? (safeHtml === undefined ? undefined : htmlToText(safeHtml)),
    descriptionHtml: safeHtml ?? (description === undefined ? undefined : sanitizeRichText(escapeHtml(description), "description", "description")),
  };
}

/** The full-text document the storefront search reads; the database does not fill it. Same fields as the seed's. */
export const productSearch = (row: Pick<Product, "title" | "description" | "vendor" | "productType" | "tags">) =>
  sql`to_tsvector('simple', ${[row.title, row.description, row.vendor, row.productType, ...row.tags].join(" ")})`;

// ---- products ----------------------------------------------------------------------------------

export async function createProduct(tx: Tx, orgId: string, input: ReturnType<typeof productInput>) {
  const row = await insertProduct(tx, orgId, input);
  await queueProduct(tx, "products/create", row);
  await syncProducts(tx, orgId, [row.id]);
  return summary(row);
}

/** The product row alone: the caller queues products/create and syncs smart collections once the product is complete (see product-create.ts). */
export async function insertProduct(tx: Tx, orgId: string, input: ReturnType<typeof productInput>) {
  const { publishDate, ...patch } = input;
  const { title, handle } = patch;
  if (title === undefined) throw new UserError(400, "title is required", { field: "title" });
  if (handle === undefined) throw new UserError(400, "handle is required", { field: "handle" });
  const content = descriptionFields(patch);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(products).values({
    ...patch, ...content, orgId, id: randomUUIDv7(), legacyId, title, handle,
    // A publish date, past or future, is the time the product goes on sale; without one an active (or unlisted) product is on sale now.
    publishedAt: publishDate ?? (!patch.status || patch.status === "active" || patch.status === "unlisted" ? sql`now()` : null),
    search: productSearch({ title, description: content.description ?? "", vendor: patch.vendor ?? "", productType: patch.productType ?? "", tags: patch.tags ?? [] }),
  }).returning();
  return row;
}

export async function updateProduct(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof productInput>) {
  const { publishDate, ...patch } = input;
  const current = await lockProduct(tx, orgId, id);
  requireVersion(expected, current.version);
  const content = descriptionFields(patch);
  const [row] = await tx.update(products).set({
    ...patch, ...content, updatedAt: sql`now()`, version: current.version + 1,
    // null clears the schedule: on sale now when active. Otherwise a product that becomes active for the first time goes on sale now.
    publishedAt: publishDate !== undefined ? (publishDate ?? ((patch.status ?? current.status) === "active" || (patch.status ?? current.status) === "unlisted" ? sql`now()` : null)) : (patch.status === "active" || patch.status === "unlisted") && !current.publishedAt ? sql`now()` : undefined,
    search: productSearch({
      title: patch.title ?? current.title, description: content.description ?? current.description,
      vendor: patch.vendor ?? current.vendor, productType: patch.productType ?? current.productType, tags: patch.tags ?? current.tags,
    }),
  }).where(and(eq(products.orgId, orgId), eq(products.id, id))).returning();
  // The listings are cached under a tag that only create and delete purge, so entering or leaving `active` goes out as one.
  const entered = current.status !== "active" && row.status === "active";
  const left = current.status === "active" && row.status !== "active";
  await queueProduct(tx, entered ? "products/create" : left ? "products/delete" : "products/update", row, current.handle);
  await syncProducts(tx, orgId, [id]);
  return summary(row);
}

/** Only a request approved for a specific variant snapshot can also remove its unreferenced variants. */
export async function deleteProduct(tx: Tx, orgId: string, id: string, expected: number, variantVersions?: unknown) {
  const row = await lockProduct(tx, orgId, id);
  requireVersion(expected, row.version);
  if (variantVersions !== undefined) {
    const members = await variantMembers(tx, orgId, id).for("update");
    assertVariantVersions(members, variantVersions);
    await removeUnreferenced(tx, orgId, id, members.map(member => member.id));
  }
  await tx.delete(products).where(and(eq(products.orgId, orgId), eq(products.id, id)));
  // The owner of each of these rows is polymorphic. No foreign key cascades its deletion.
  await tx.delete(channelPublications).where(and(eq(channelPublications.orgId, orgId), eq(channelPublications.resourceType, "product"), eq(channelPublications.resourceId, id)));
  await tx.delete(translations).where(and(eq(translations.orgId, orgId), eq(translations.resourceType, "product"), eq(translations.resourceId, id)));
  await tx.delete(metafields).where(and(eq(metafields.orgId, orgId), eq(metafields.ownerType, "PRODUCT"), eq(metafields.ownerId, id)));
  await queueProduct(tx, "products/delete", row);
  return summary({ ...row, version: row.version + 1 });
}

// ---- collections -------------------------------------------------------------------------------

export async function lockCollection(tx: Tx, orgId: string, id: string) {
  const [row] = await tx.select().from(collections)
    .where(and(eq(collections.orgId, orgId), eq(collections.id, id))).for("no key update");
  if (!row) throw new WriteError(404, "Collection not found");
  return row;
}

export async function createCollection(tx: Tx, orgId: string, input: ReturnType<typeof collectionInput>) {
  const { publishDate, ...patch } = input;
  const title = required(patch.title, "title");
  const handle = required(patch.handle, "handle");
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(collections).values({ ...patch, ...descriptionFields(patch), orgId, id: randomUUIDv7(), legacyId, title, handle, publishedAt: publishDate ?? null }).returning();
  await queueEvent(tx, orgId, "collections/create", "Collection", row);
  return summary(row);
}

export async function updateCollection(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof collectionInput>) {
  const { publishDate, ...patch } = input;
  const current = await lockCollection(tx, orgId, id);
  requireVersion(expected, current.version);
  const [row] = await tx.update(collections).set({ ...patch, ...descriptionFields(patch), publishedAt: publishDate, updatedAt: sql`now()`, version: current.version + 1 })
    .where(and(eq(collections.orgId, orgId), eq(collections.id, id))).returning();
  await queueEvent(tx, orgId, "collections/update", "Collection", row, current.handle);
  return summary(row);
}

export async function deleteCollection(tx: Tx, orgId: string, id: string, expected: number) {
  const row = await lockCollection(tx, orgId, id);
  requireVersion(expected, row.version);
  await tx.delete(collections).where(and(eq(collections.orgId, orgId), eq(collections.id, id)));
  await queueEvent(tx, orgId, "collections/delete", "Collection", row);
  return summary({ ...row, version: row.version + 1 });
}

/**
 * Adds a product to a collection or removes it. The collection's version is the guard, because its product list changes.
 * Adding a member that is already in, or removing one that is not, changes nothing: no version bump and no webhook.
 */
export async function setMembership(tx: Tx, orgId: string, collectionId: string, productId: string, expected: number, add: boolean) {
  const product = await lockProduct(tx, orgId, productId);
  const collection = await lockCollection(tx, orgId, collectionId);
  requireVersion(expected, collection.version);

  const member = and(eq(collectionProducts.orgId, orgId), eq(collectionProducts.collectionId, collectionId), eq(collectionProducts.productId, productId));
  if (add) {
    const [last] = await tx.select({ n: sql<number>`coalesce(max(${collectionProducts.position}), -1)` }).from(collectionProducts)
      .where(and(eq(collectionProducts.orgId, orgId), eq(collectionProducts.collectionId, collectionId)));
    const [link] = await tx.insert(collectionProducts).values({ orgId, collectionId, productId, position: last.n + 1 }).onConflictDoNothing().returning();
    if (!link) return summary(collection);
  } else if (!(await tx.delete(collectionProducts).where(member).returning()).length) {
    return summary(collection);
  }

  const [row] = await tx.update(collections).set({ version: collection.version + 1, updatedAt: sql`now()` })
    .where(and(eq(collections.orgId, orgId), eq(collections.id, collectionId))).returning();
  await queueEvent(tx, orgId, "collections/update", "Collection", row);
  await queueProduct(tx, "products/update", product);
  return summary(row);
}

// ---- pages -------------------------------------------------------------------------------------

export async function createPage(tx: Tx, orgId: string, input: ReturnType<typeof pageInput>) {
  const { publishDate, ...patch } = input;
  const title = required(patch.title, "title");
  const handle = patch.handle ?? slugify(title);
  const { redirectNewHandle: _redirect, ...values } = patch;
  const bodyHtml = sanitizeRichText(patch.bodyHtml ?? "", "page", "bodyHtml");
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(pages).values({ ...values, bodyHtml, orgId, id: randomUUIDv7(), legacyId, title, handle, bodySummary: htmlToText(bodyHtml), publishedAt: publishDate ?? null }).returning();
  await queueEvent(tx, orgId, "pages/create", "Page", row);
  return summary(row);
}

export async function updatePage(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof pageInput>) {
  const { publishDate, ...patch } = input;
  const key = and(eq(pages.orgId, orgId), eq(pages.id, id));
  const [current] = await tx.select().from(pages).where(key).for("no key update");
  if (!current) throw new WriteError(404, "Page not found");
  requireVersion(expected, current.version);
  const { redirectNewHandle, ...values } = patch;
  const bodyHtml = patch.bodyHtml === undefined ? undefined : sanitizeRichText(patch.bodyHtml, "page", "bodyHtml");
  const [row] = await tx.update(pages).set({
    ...values, bodyHtml, publishedAt: publishDate, bodySummary: bodyHtml === undefined ? undefined : htmlToText(bodyHtml), updatedAt: sql`now()`, version: current.version + 1,
  }).where(key).returning();
  if (redirectNewHandle && current.handle !== row.handle) {
    await createRedirect(tx, orgId, { path: `/pages/${current.handle}`, target: `/pages/${row.handle}` });
  }
  await queueEvent(tx, orgId, "pages/update", "Page", row, current.handle);
  return summary(row);
}
