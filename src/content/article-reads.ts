// Reading articles, for the operator's content screen: a page of them (the body left out, it can be 200 000 characters) and one with its body.
// Fields follow Shopify's Article: author {name}, summary, isPublished, publishedAt, image {url, altText}, tags, blog {id, handle, title}; `seo`
// is Archway's, as in the write (blog.ts). Newest first is not promised: a page walks the primary key in id order, like every admin list.
import { and, asc, eq, gt, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { uuid, WriteError } from "../admin/input.ts";
import { pageArgs, pageOf } from "../admin/paging.ts";
import type { Queryable } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import { gid } from "../format.ts";

type Row = { article: typeof cm.articles.$inferSelect; blog: { id: string; handle: string; title: string } };

const present = ({ article: a, blog }: Row, withBody: boolean) => ({
  id: a.id, legacyResourceId: String(a.legacyId), admin_graphql_api_id: gid("Article", a.legacyId), handle: a.handle, title: a.title,
  author: { name: a.authorName }, summary: a.excerpt, ...(withBody ? { body: a.contentHtml } : {}),
  isPublished: a.publishedAt !== null && a.publishedAt <= new Date(), publishedAt: a.publishedAt,
  image: a.imageUrl ? { url: a.imageUrl, altText: a.imageAlt } : null, tags: a.tags,
  blog: { id: blog.id, handle: blog.handle, title: blog.title }, seo: { title: a.seoTitle, description: a.seoDescription },
  createdAt: a.createdAt, updatedAt: a.updatedAt, version: a.version,
});

/** The article columns joined to their blog (both filtered by the org). */
const select = (db: Queryable) => db.select({ article: cm.articles, blog: { id: cm.blogs.id, handle: cm.blogs.handle, title: cm.blogs.title } })
  .from(cm.articles).innerJoin(cm.blogs, and(eq(cm.blogs.orgId, cm.articles.orgId), eq(cm.blogs.id, cm.articles.blogId)));

export function registerArticleReads(app: Hono, kit: AdminKit): void {
  const { org, read } = kit;

  // GET /articles?first=&after=&blogId=&handle=&published=true|false
  app.get(`${org}/articles`, read(async (db, orgId, c) => {
    const { limit, after } = pageArgs(c);
    const blogId = c.req.query("blogId");
    const handle = c.req.query("handle");
    const published = c.req.query("published");
    if (published !== undefined && published !== "true" && published !== "false") throw new WriteError(400, "published must be true or false");
    const a = cm.articles;
    // "Published" is a question about now: a future publish date is not published yet. It is asked in SQL, so a page is full when it says there is a next one.
    const live = published === undefined ? undefined : published === "true" ? and(isNotNull(a.publishedAt), lte(a.publishedAt, sql`now()`)) : or(isNull(a.publishedAt), gt(a.publishedAt, sql`now()`));
    const rows = await select(db).where(and(
      eq(a.orgId, orgId), after ? gt(a.id, after) : undefined, live, blogId === undefined ? undefined : eq(a.blogId, uuid(blogId, "blogId")),
      handle === undefined ? undefined : eq(a.handle, handle.toLowerCase()),
    )).orderBy(asc(a.id)).limit(limit + 1);
    const { items, pageInfo } = pageOf(rows.map((row) => ({ id: row.article.id, row })), limit);
    return { articles: items.map((i) => present(i.row, false)), pageInfo };
  }));

  app.get(`${org}/articles/:articleId`, read(async (db, orgId, c) => {
    const [row] = await select(db).where(and(eq(cm.articles.orgId, orgId), eq(cm.articles.id, kit.id(c, "articleId"))));
    if (!row) throw new WriteError(404, "Article not found");
    return present(row, true);
  }));
}
