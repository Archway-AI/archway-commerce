// BlogCreateInput, BlogUpdateInput, ArticleCreateInput and ArticleUpdateInput use Shopify field names.
// Commerce adds SEO and blog visibility. Omitted update fields preserve the current value.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { allocateLegacyIds, requireVersion, summary } from "../admin/catalog.ts";
import { assertKnownKeys, object, required, richTextInput, sanitizeRichText, uuid, UserError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { articles, blogs, metafields, pages } from "../db/schema.ts";
import { gid, parseGid } from "../format.ts";
import { queueContentEvent, slugify } from "./common.ts";
import { array, bool, handle, nullableStr, optStr, str } from "./input.ts";
import { createRedirect, redirectInput } from "./redirects.ts";

type Input = Record<string, unknown>;
type Resource = { id: string; legacyId: bigint; handle: string; title: string };
type Article = typeof articles.$inferSelect;

function publication(input: Input): Date | null | undefined {
  const publish = bool(input.isPublished, "isPublished");
  const raw = optStr(input.publishDate, "publishDate");
  let date: Date | undefined;
  if (raw !== undefined) {
    date = new Date(raw);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(raw) || Number.isNaN(date.getTime()))
      throw new UserError(400, "publishDate must be an ISO 8601 date and time", { field: "publishDate" });
  }
  return publish === false ? null : date ?? (publish ? new Date() : undefined);
}

export function blogPatch(input: Input) {
  const seo = input.seo === undefined ? {} : object(input.seo, "seo");
  return {
    title: optStr(input.title, "title", { max: 255 }), handle: input.handle === undefined ? undefined : handle(input.handle),
    publishedAt: publication(input),
    seoTitle: nullableStr(seo.title, "seo.title", { empty: true }), seoDescription: nullableStr(seo.description, "seo.description", { empty: true }),
  };
}

export function blogInput(input: Input) {
  assertKnownKeys(input, ["title", "handle", "isPublished", "publishDate", "seo"]);
  const patch = blogPatch(input);
  const title = required(patch.title, "title");
  return { ...patch, title, handle: patch.handle ?? slugify(title) };
}

export function articlePatch(input: Input) {
  const author = input.author == null ? input.author : object(input.author, "author");
  const image = input.image == null ? input.image : object(input.image, "image");
  const url = image ? str(image.url, "image.url", { max: 2048 }) : image;
  if (url && (!URL.canParse(url) || !/^https?:\/\//i.test(url))) throw new UserError(400, "image.url must be an http(s) URL", { field: "image.url" });
  const blogId = optStr(input.blogId, "blogId");
  if (blogId !== undefined) {
    const parsed = parseGid(blogId);
    if (parsed?.type !== "Blog") uuid(blogId, "blogId");
    else if (BigInt(parsed.id) > 9223372036854775807n) throw new UserError(400, "blogId is out of range", { field: "blogId" });
  }
  return {
    ...blogPatch(input), blogId,
    // An article's body and summary are rich text, sanitized here so that every write path (admin create and update, the
    // importer) stores them sanitized with the page profile.
    contentHtml: input.body === undefined ? undefined : sanitizeRichText(richTextInput(input.body, "body"), "page", "body"),
    excerpt: input.summary === undefined ? undefined : sanitizeRichText(richTextInput(input.summary, "summary"), "page", "summary"),
    authorName: author === null ? "" : author && str(author.name, "author.name", { max: 255 }),
    imageUrl: url, imageAlt: image ? nullableStr(image.altText, "image.altText", { empty: true }) ?? null : image,
    tags: array(input.tags, "tags")?.map((tag, i) => str(tag, `tags[${i}]`, { max: 255 })),
  };
}

export function articleInput(input: Input) {
  assertKnownKeys(input, ["title", "handle", "isPublished", "publishDate", "seo", "blogId", "body", "summary", "author", "image", "tags"]);
  const patch = articlePatch(input);
  const title = required(patch.title, "title");
  return { ...patch, blogId: required(patch.blogId, "blogId"), title, handle: patch.handle ?? slugify(title),
    publishedAt: patch.publishedAt === undefined ? new Date() : patch.publishedAt };
}

async function blogRef(tx: Tx, orgId: string, id: string) {
  const legacy = parseGid(id);
  const key = legacy?.type === "Blog" ? eq(blogs.legacyId, BigInt(legacy.id)) : eq(blogs.id, id);
  const [blog] = await tx.select({ id: blogs.id, handle: blogs.handle }).from(blogs).where(and(eq(blogs.orgId, orgId), key)).for("share");
  if (!blog) throw new UserError(404, "Blog not found", { field: "blogId" });
  return blog;
}

function event(tx: Tx, orgId: string, kind: "Blog" | "Article" | "Page", verb: "create" | "update" | "delete", row: Resource, blogHandle?: string) {
  const topic = kind === "Blog" ? `blogs/${verb}` : kind === "Article" ? `articles/${verb}` : `pages/${verb}`;
  return queueContentEvent(tx, orgId, topic, {
    id: Number(row.legacyId), handle: row.handle, title: row.title, admin_graphql_api_id: gid(kind, row.legacyId), blog_handle: blogHandle,
  });
}

export async function createBlog(tx: Tx, orgId: string, input: ReturnType<typeof blogInput>) {
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(blogs).values({ ...input, orgId, id: randomUUIDv7(), legacyId, updatedAt: sql`clock_timestamp()` }).returning();
  await event(tx, orgId, "Blog", "create", row);
  return summary(row);
}

export async function createArticle(tx: Tx, orgId: string, input: ReturnType<typeof articleInput>) {
  const blog = await blogRef(tx, orgId, input.blogId);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(articles).values({ ...input, blogId: blog.id, orgId, id: randomUUIDv7(), legacyId, updatedAt: sql`clock_timestamp()` }).returning();
  await event(tx, orgId, "Article", "create", row, blog.handle);
  return summary(row);
}

const UPDATE_FIELDS = {
  blog: ["title", "handle", "isPublished", "publishDate", "seo", "redirectNewHandle", "redirectArticles"],
  article: ["title", "handle", "isPublished", "publishDate", "seo", "redirectNewHandle", "blogId", "body", "summary", "author", "image", "tags"],
} as const;

/** Blog and article updates must name at least one field and use only known fields. */
export function updateFields(kind: keyof typeof UPDATE_FIELDS, input: Input) {
  const known: readonly string[] = UPDATE_FIELDS[kind];
  const unknown = Object.keys(input).find((key) => key !== "expectedVersion" && !known.includes(key));
  if (unknown) throw new UserError(400, `${unknown} is not a field of ${kind === "article" ? "an article" : "a blog"} update`, { field: unknown });
  if (!Object.keys(input).some((key) => key !== "expectedVersion")) throw new UserError(400, "give at least one field to change");
}

export function redirectOptions(input: Input) {
  return { redirectNewHandle: bool(input.redirectNewHandle, "redirectNewHandle"), redirectArticles: bool(input.redirectArticles, "redirectArticles") };
}

export function deleteTarget(input: Input) {
  if (input.redirectTo === undefined) return undefined;
  return redirectInput({ target: str(input.redirectTo, "redirectTo", { max: 2048 }) }).target;
}

// Saving "published" again preserves the original publication date. A scheduled item can still be published immediately.
function retainPublication(body: Input, current: Date | null, proposed: Date | null | undefined) {
  return body.isPublished === true && body.publishDate === undefined && current !== null && current <= new Date() ? current : proposed;
}

export async function updateBlog(tx: Tx, orgId: string, id: string, expected: number, body: Input) {
  const patch = blogPatch(body), options = redirectOptions(body);
  const key = and(eq(blogs.orgId, orgId), eq(blogs.id, id));
  const [current] = await tx.select().from(blogs).where(key).for("update");
  if (!current) throw new UserError(404, "Blog not found", { field: "id" });
  requireVersion(expected, current.version);
  patch.publishedAt = retainPublication(body, current.publishedAt, patch.publishedAt);
  const [row] = await tx.update(blogs).set({ ...patch, updatedAt: sql`clock_timestamp()`, version: current.version + 1 }).where(key).returning();
  if (current.handle !== row.handle) {
    const path = `/blogs/${current.handle}`, target = `/blogs/${row.handle}`;
    if (options.redirectNewHandle) await createRedirect(tx, orgId, { path, target });
    if (options.redirectArticles) {
      const children = await tx.select({ handle: articles.handle }).from(articles).where(and(eq(articles.orgId, orgId), eq(articles.blogId, id)));
      for (const a of children) await createRedirect(tx, orgId, { path: `${path}/${a.handle}`, target: `${target}/${a.handle}` });
    }
  }
  await event(tx, orgId, "Blog", "update", row);
  return summary(row);
}

const articlePath = (blog: string, a: Article) => `/blogs/${blog}/${a.handle}`;

// Take the parent lock first, just as a cascading blog delete does. A concurrent article move changes its version.
async function lockArticle(tx: Tx, orgId: string, id: string, expected: number) {
  const key = and(eq(articles.orgId, orgId), eq(articles.id, id));
  const parent = tx.select({ blogId: articles.blogId }).from(articles).where(key);
  const [blog] = await tx.select({ id: blogs.id, handle: blogs.handle }).from(blogs)
    .where(and(eq(blogs.orgId, orgId), eq(blogs.id, parent))).for("share");
  const [row] = await tx.select().from(articles).where(key).for("update");
  if (!row || !blog) throw new UserError(404, "Article not found", { field: "id" });
  requireVersion(expected, row.version);
  return { row, blog, key };
}

export async function updateArticle(tx: Tx, orgId: string, id: string, expected: number, body: Input) {
  const patch = articlePatch(body), options = redirectOptions(body);
  const { row: current, blog: oldBlog, key } = await lockArticle(tx, orgId, id, expected);
  patch.publishedAt = retainPublication(body, current.publishedAt, patch.publishedAt);
  const blog = patch.blogId === undefined || patch.blogId === current.blogId ? oldBlog : await blogRef(tx, orgId, patch.blogId);
  const [row] = await tx.update(articles).set({ ...patch, blogId: blog.id,
    ...(patch.imageUrl !== undefined && patch.imageUrl !== current.imageUrl ? { imageLegacyId: null, imageWidth: null, imageHeight: null } : {}),
    updatedAt: sql`clock_timestamp()`, version: current.version + 1 }).where(key).returning();
  const path = articlePath(oldBlog.handle, current), target = articlePath(blog.handle, row);
  if (options.redirectNewHandle && path !== target) await createRedirect(tx, orgId, { path, target });
  await event(tx, orgId, "Article", "update", row, blog.handle);
  return summary(row);
}

const clearFields = (tx: Tx, orgId: string, type: "PAGE" | "ARTICLE" | "BLOG", id: string) =>
  tx.delete(metafields).where(and(eq(metafields.orgId, orgId), eq(metafields.ownerType, type), eq(metafields.ownerId, id)));

export async function deleteArticle(tx: Tx, orgId: string, id: string, expected: number, target?: string) {
  const { row, blog, key } = await lockArticle(tx, orgId, id, expected);
  if (target) await createRedirect(tx, orgId, { path: articlePath(blog.handle, row), target });
  await clearFields(tx, orgId, "ARTICLE", id);
  await tx.delete(articles).where(key);
  await event(tx, orgId, "Article", "delete", row, blog.handle);
  return summary(row);
}

export async function deleteBlog(tx: Tx, orgId: string, id: string, expected: number, target?: string) {
  const key = and(eq(blogs.orgId, orgId), eq(blogs.id, id));
  const [row] = await tx.select().from(blogs).where(key).for("update");
  if (!row) throw new UserError(404, "Blog not found", { field: "id" });
  requireVersion(expected, row.version);
  if (target) await createRedirect(tx, orgId, { path: `/blogs/${row.handle}`, target });
  const children = await tx.select().from(articles).where(and(eq(articles.orgId, orgId), eq(articles.blogId, id))).for("update");
  for (const article of children) {
    await clearFields(tx, orgId, "ARTICLE", article.id);
    await event(tx, orgId, "Article", "delete", article, row.handle);
  }
  await clearFields(tx, orgId, "BLOG", id);
  await tx.delete(blogs).where(key); // The composite foreign key cascades to the articles.
  await event(tx, orgId, "Blog", "delete", row);
  return summary(row);
}

export async function deletePage(tx: Tx, orgId: string, id: string, expected: number, target?: string) {
  const key = and(eq(pages.orgId, orgId), eq(pages.id, id));
  const [row] = await tx.select().from(pages).where(key).for("update");
  if (!row) throw new UserError(404, "Page not found", { field: "id" });
  requireVersion(expected, row.version);
  if (target) await createRedirect(tx, orgId, { path: `/pages/${row.handle}`, target });
  await clearFields(tx, orgId, "PAGE", id);
  await tx.delete(pages).where(key);
  await event(tx, orgId, "Page", "delete", row);
  return summary(row);
}
