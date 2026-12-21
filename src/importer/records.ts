import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { allocateLegacyIds, createPage, updatePage } from "../admin/catalog.ts";
import { sanitizeHtml } from "../admin/sanitize.ts";
import { pageInput, required, UserError, WriteError, object } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { articleInput, blogInput, createArticle, createBlog } from "../content/editorial.ts";
import { queueContentEvent } from "../content/common.ts";
import type { Write } from "../content/executors.ts";
import { bool, handle, str } from "../content/input.ts";
import { createRedirect, redirectInput, updateRedirect } from "../content/redirects.ts";
import type { Queryable, Tx } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import { gid, parseGid } from "../format.ts";
import { importCollection, importMenu, importMetaobject, importMetaobjectDefinition, resolveMetafields } from "./records-content.ts";
import { importCategory, importDiscount, importGiftCard, importInventory, importSellingPlanGroup } from "./records-commerce.ts";
import { readCustomerByEmail } from "./writes.ts";
import { readProductView } from "./read.ts";

const handlers = {
  category: importCategory,
  discount: importDiscount,
  collection: importCollection,
  page: importPage,
  blog: importBlog,
  article: importArticle,
  menu: importMenu,
  redirect: importRedirect,
  inventory: importInventory,
  giftCard: importGiftCard,
  metaobjectDefinition: importMetaobjectDefinition,
  metaobject: importMetaobject,
  sellingPlanGroup: importSellingPlanGroup,
};
type Kind = keyof typeof handlers;
type Input = { kind: Kind; sourceId: string | null; data: Record<string, unknown> };
export type RecordResult = { action: "create" | "update" | "unchanged" | "skip"; id?: string; detail?: string };
export type RecordContext = { db: Queryable; orgId: string; tx?: Tx; sourceId: string | null; id?: string };
export type Handler = (context: RecordContext, data: Input["data"]) => Promise<RecordResult>;

function inputOf(body: Record<string, unknown>): Input {
  const kind = str(body.kind, "kind");
  if (!Object.hasOwn(handlers, kind)) throw new UserError(400, "Unknown Shopify record type", { field: "kind" });
  return { kind: kind as Kind, sourceId: body.sourceId == null ? null : str(body.sourceId, "sourceId"), data: object(body.data, "data") };
}

export async function mappedId(db: Queryable, orgId: string, kind: string, sourceId: string) {
  const alias = parseGid(sourceId)?.id ?? sourceId;
  const { rows } = await db.execute<{ record_id: string }>(sql`select record_id from base.cm__shopify_import_records
    where org_id = ${orgId} and kind = ${kind} and (source_id = ${sourceId} or source_id = ${alias})
    order by source_id = ${sourceId} desc limit 1`);
  return rows[0]?.record_id;
}

/** The source ID has priority. A natural key also covers an earlier import from a CSV without IDs. */
export async function findRecord<Row extends { id: string }>(c: RecordContext, find: (where: SQL) => Promise<Row[]>, idColumn: SQLWrapper, natural: SQL): Promise<Row | undefined> {
  const [bySource] = c.id ? await find(eq(idColumn, c.id)) : [];
  return bySource ?? (await find(natural))[0];
}

export async function saveRecord(
  c: RecordContext, existing: { id: string } | undefined, changed: boolean, write: (tx: Tx) => Promise<{ id: string }>,
): Promise<RecordResult> {
  if (existing && !changed) return { action: "unchanged", id: existing.id };
  const written = c.tx ? await write(c.tx) : existing;
  return { action: existing ? "update" : "create", id: written?.id };
}

async function runRecord(context: Omit<RecordContext, "sourceId" | "id">, input: Input) {
  const { db, orgId, tx } = context;
  const { kind, sourceId, data } = input;
  if (tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${orgId + ":shopify-import"}, 0))`);
  const id = sourceId ? await mappedId(db, orgId, kind, sourceId) : undefined;
  const result = await handlers[kind]({ ...context, sourceId, id }, data);
  const needsSourceLink = !!sourceId && !!result.id && id !== result.id && !["inventory", "category"].includes(kind);
  if (tx && needsSourceLink) {
    await tx.execute(sql`insert into base.cm__shopify_import_records (org_id, kind, source_id, record_id)
      values (${orgId}, ${kind}, ${sourceId}, ${result.id})
      on conflict (org_id, kind, source_id) do update set record_id = excluded.record_id`);
  }
  return tx ? result : { ...result, needsSourceLink };
}

function checkedForAction(body: Record<string, unknown>, giftCard: boolean) {
  try {
    const parsed = inputOf(body);
    if ((parsed.kind === "giftCard") !== giftCard) throw new UserError(400, "Use the route for this Shopify record type", { field: "kind" });
    if (giftCard) assertGiftCardDigest(parsed.data);
    return parsed;
  } catch (e) { throw asUserError(e); }
}

export function importedRecordExecutors(write: Write) {
  const apply = (giftCard: boolean) => write(200, async (tx, orgId, p) => {
    try { return await runRecord({ db: tx, tx, orgId }, checkedForAction(object(p.body, "body"), giftCard)); }
    catch (e) { throw asUserError(e); }
  });
  return { "cm.import.upsert_record": apply(false), "cm.gift_card.import": apply(true) };
}

export function registerImportedRecordRoutes(app: Hono, kit: AdminKit) {
  const { org, read, write } = kit;
  app.post(`${org}/imports/records`, write("cm.import.upsert_record", async (_orgId, body) => ({ body: checkedForAction(body, false) })));
  app.post(`${org}/imports/gift-cards`, write("cm.gift_card.import", async (_orgId, body) => ({ body: checkedForAction(body, true) })));
  app.post(`${org}/imports/records/preview`, read(async (db, orgId, c) => {
    try {
      const input = inputOf(object(await requestJson(c), "body"));
      if (input.kind === "giftCard") assertGiftCardDigest(input.data);
      return await runRecord({ db, orgId }, input);
    } catch (e) { throw asUserError(e); }
  }));
  app.post(`${org}/imports/resolve-metafields`, read(async (db, orgId, c) => {
    try {
      const { fields } = object(await requestJson(c), "body");
      return await resolveMetafields({ db, orgId, sourceId: null }, fields);
    } catch (e) { throw asUserError(e); }
  }));
  app.get(`${org}/imports/product`, read(async (db, orgId, c) => {
    const sourceId = str(c.req.query("sourceId"), "sourceId");
    const [product] = await db.select({ handle: cm.products.handle }).from(cm.products)
      .where(and(eq(cm.products.orgId, orgId), eq(cm.products.shopifyId, sourceId)));
    return { product: product ? await readProductView(db, orgId, product.handle, true) : null };
  }));
  app.get(`${org}/imports/customer`, read(async (db, orgId, c) => {
    const sourceId = str(c.req.query("sourceId"), "sourceId");
    const [customer] = await db.select({ email: cm.customers.email }).from(cm.customers)
      .where(and(eq(cm.customers.orgId, orgId), eq(cm.customers.shopifyId, sourceId)));
    return { customer: customer ? await readCustomerByEmail(db, orgId, customer.email) : null };
  }));
}

const requestJson = (c: Context) => c.req.json().catch(() => null);
function asUserError(e: unknown) {
  return e instanceof WriteError && !e.userErrors ? new UserError(e.status, e.message) : e;
}
function assertGiftCardDigest(data: Record<string, unknown>) {
  if (data.code !== undefined || (data.codeSha256 !== null && (typeof data.codeSha256 !== "string" || !/^[a-f0-9]{64}$/.test(data.codeSha256)))) {
    throw new UserError(400, "Pass the normalized code digest or null", { field: ["data", "codeSha256"] });
  }
}

async function importRedirect(c: RecordContext, body: Input["data"]): Promise<RecordResult> {
  const patch = redirectInput(body);
  const path = required(patch.path, "path");
  const target = required(patch.target, "target");
  const t = cm.urlRedirects;
  const existing = await findRecord(c, (where) => c.db.select().from(t).where(and(eq(t.orgId, c.orgId), where)).limit(1),
    t.id, sql`lower(${t.path}) = lower(${path})`);
  return saveRecord(c, existing, existing?.path !== path || existing?.target !== target, (tx) =>
    existing ? updateRedirect(tx, c.orgId, existing.id, existing.version, patch) : createRedirect(tx, c.orgId, patch));
}

async function importPage(c: RecordContext, body: Input["data"]): Promise<RecordResult> {
  const patch = pageInput({ ...body, bodyHtml: body.body });
  const pageHandle = handle(patch.handle);
  const published = bool(body.isPublished, "isPublished") ?? true;
  const t = cm.pages;
  const existing = await findRecord(c, (where) => c.db.select().from(t).where(and(eq(t.orgId, c.orgId), where)).limit(1), t.id, eq(t.handle, pageHandle));
  const changed = existing?.title !== patch.title || existing?.handle !== pageHandle || existing?.bodyHtml !== (patch.bodyHtml === undefined ? undefined : sanitizeHtml(patch.bodyHtml, "page")) || existing?.published !== published;
  return saveRecord(c, existing, changed, (tx) =>
    existing ? updatePage(tx, c.orgId, existing.id, existing.version, { ...patch, published }) : createPage(tx, c.orgId, { ...patch, published }));
}

async function importBlog(c: RecordContext, body: Input["data"]): Promise<RecordResult> {
  const patch = blogInput(body);
  const t = cm.blogs;
  const existing = await findRecord(c, (where) => c.db.select().from(t).where(and(eq(t.orgId, c.orgId), where)).limit(1), t.id, eq(t.handle, patch.handle));
  return saveRecord(c, existing, existing?.title !== patch.title || existing?.handle !== patch.handle, async (tx) => {
    if (!existing) return createBlog(tx, c.orgId, patch);
    const [row] = await tx.update(t).set({ ...patch, version: sql`${t.version} + 1`, updatedAt: new Date() })
      .where(and(eq(t.orgId, c.orgId), eq(t.id, existing.id))).returning();
    await queueContentEvent(tx, c.orgId, "blogs/update", { id: Number(row.legacyId), handle: row.handle, title: row.title, admin_graphql_api_id: gid("Blog", row.legacyId) });
    return row;
  });
}

async function importArticle(c: RecordContext, body: Input["data"]): Promise<RecordResult> {
  const blogRef = str(body.blogRef, "blogRef");
  const id = await mappedId(c.db, c.orgId, "blog", blogRef);
  const t = cm.articles, b = cm.blogs;
  const [blog] = await c.db.select().from(b).where(and(eq(b.orgId, c.orgId), id ? eq(b.id, id) : eq(b.handle, blogRef)));
  if (!blog) {
    if (!c.tx) return { action: "create" };
    return { action: "skip", detail: "The article's blog was not imported" };
  }
  const image = body.image == null ? null : object(body.image, "image");
  const { blogRef: _blogRef, publishedAt: _publishedAt, ref: _ref, sourceId: _sourceId, status: _status, warnings: _warnings, ...articleFields } = body; // read above, or the export's envelope
  const patch = articleInput({ ...articleFields, blogId: blog.id, author: body.author ? { name: body.author } : undefined,
    image: image ? { url: image.url, altText: image.alt } : null, publishDate: body.publishedAt ?? undefined });
  const [existing] = await c.db.select().from(t).where(and(eq(t.orgId, c.orgId), c.id
    ? eq(t.id, c.id) : and(eq(t.blogId, blog.id), eq(t.handle, patch.handle)))).limit(1);
  const tags = Array.isArray(body.tags) ? body.tags.map((x) => str(x, "tags")) : [];
  if (patch.publishedAt && !body.publishedAt && existing?.publishedAt) patch.publishedAt = existing.publishedAt;
  const changed = !existing || (Object.keys(patch) as (keyof typeof patch)[]).some((key) => patch[key] !== undefined &&
    String(patch[key] ?? "") !== String(existing[key] ?? "")) || JSON.stringify(existing.tags) !== JSON.stringify(tags);
  return saveRecord(c, existing, changed, async (tx) => {
    const key = (id: string) => and(eq(t.orgId, c.orgId), eq(t.id, id));
    if (!existing) {
      const made = await createArticle(tx, c.orgId, patch);
      if (tags.length || image) {
        const [imageLegacyId] = image ? await allocateLegacyIds(tx, c.orgId) : [null];
        await tx.update(t).set({ tags, imageLegacyId }).where(key(made.id));
      }
      return made;
    }
    const [row] = await tx.update(t).set({ ...patch, tags, version: sql`${t.version} + 1`, updatedAt: new Date() }).where(key(existing.id)).returning();
    await queueContentEvent(tx, c.orgId, "articles/update", { id: Number(row.legacyId), handle: row.handle, title: row.title, blog_handle: blog.handle, admin_graphql_api_id: gid("Article", row.legacyId) });
    return row;
  });
}
