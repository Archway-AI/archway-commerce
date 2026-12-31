import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { uuid, WriteError } from "../../admin/input.ts";
import { sanitizeHtml } from "../../admin/sanitize.ts";
import { withTx } from "../../db/client.ts";
import type { Db, Queryable } from "../../db/client.ts";
import { withOrg } from "../../db/org-scope.ts";
import { articles, blogs, pages, metaobjects, metaobjectDefinitions as definitions, contentPreviews as previews } from "../../db/schema.ts";
import type { Executor } from "../../governance/run.ts";
import { queueContentEvent } from "../common.ts";
import { oneOf } from "../input.ts";
import { isSectionType } from "./definitions.ts";
import { readLanding } from "./landing.ts";

const digest = (token: string) => createHash("sha256").update(token).digest("hex");
export const previewInput = (params: Record<string, unknown>) => ({
  kind: oneOf(params.kind, "kind", ["page", "article", "blog", "section"] as const), id: uuid(params.id, "id"),
});

export const issuePreview: Executor = async ({ db, orgId }, params) => {
  const { kind, id } = previewInput(params);
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + 15 * 60_000);
  await withTx(db, async tx => {
    const table = { page: pages, article: articles, blog: blogs, section: metaobjects }[kind];
    const [row] = await tx.select({ id: table.id }).from(table).where(and(eq(table.orgId, orgId), eq(table.id, id))).for("key share");
    if (!row) throw new WriteError(404, "Content not found");
    if (kind === "section") {
      const entry = await readSection(tx, orgId, id);
      if (!entry) throw new WriteError(404, "Section not found");
    }
    await tx.delete(previews).where(and(eq(previews.orgId, orgId), lte(previews.expiresAt, sql`now()`)));
    await tx.insert(previews).values({ orgId, tokenSha256: digest(token), pageId: kind === "page" ? id : null, articleId: kind === "article" ? id : null,
      blogId: kind === "blog" ? id : null, sectionId: kind === "section" ? id : null, expiresAt });
    await queueContentEvent(tx, orgId, "content/preview", { kind, id, expiresAt: expiresAt.toISOString() });
  }, { orgId });
  return { status: 201, body: { kind, id, expiresAt: expiresAt.toISOString() }, once: { token, path: `/content/preview/${orgId}?token=${token}` } };
};

async function readSection(db: Queryable, orgId: string, id: string) {
  const o = metaobjects, d = definitions;
  const [row] = await db.select({ handle: o.handle, type: d.type, fields: o.fields }).from(o)
    .innerJoin(d, and(eq(d.id, o.definitionId), eq(d.orgId, o.orgId))).where(and(eq(o.orgId, orgId), eq(o.id, id)));
  return row && isSectionType(row.type) ? row : null;
}

const ORG = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function registerPreviewRead(app: Hono, db: Db) {
  const read = async (c: Context) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    const missing = () => c.json({ error: "Preview not found or expired" }, 404);
    const orgId = c.req.param("orgId") ?? "", token = c.req.query("token") ?? "";
    if (!ORG.test(orgId) || !/^[A-Za-z0-9_-]{43}$/.test(token)) return missing();
    const [grant] = await db.select().from(previews).where(and(eq(previews.orgId, orgId), eq(previews.tokenSha256, digest(token)), gt(previews.expiresAt, sql`now()`)));
    if (grant?.pageId) {
      const page = await readLanding(db, orgId, grant.pageId).catch(error => {
        if (error instanceof WriteError && error.status === 404) return null;
        throw error;
      });
      if (!page) return missing();
      return c.json({ kind: "page", title: page.title, handle: page.handle, body: sanitizeHtml(page.body, "page"), seo: page.seo, sections: page.sections.map(({ type, handle, fields }) => ({ type, handle, fields })) });
    }
    if (grant?.blogId) {
      const [b] = await db.select().from(blogs).where(and(eq(blogs.orgId, orgId), eq(blogs.id, grant.blogId)));
      if (!b) return missing();
      const posts = await db.select({ title: articles.title, handle: articles.handle }).from(articles)
        .where(and(eq(articles.orgId, orgId), eq(articles.blogId, b.id), lte(articles.publishedAt, sql`now()`))).orderBy(articles.legacyId);
      return c.json({ kind: "blog", title: b.title, handle: b.handle, seo: { title: b.seoTitle, description: b.seoDescription }, articles: posts });
    }
    if (grant?.sectionId) {
      const entry = await readSection(db, orgId, grant.sectionId);
      return entry ? c.json({ kind: "section", ...entry }) : missing();
    }
    if (grant?.articleId) {
      const [a] = await db.select().from(articles).where(and(eq(articles.orgId, orgId), eq(articles.id, grant.articleId)));
      if (a) return c.json({ kind: "article", title: a.title, handle: a.handle, body: sanitizeHtml(a.contentHtml, "page"), summary: sanitizeHtml(a.excerpt, "page"), author: { name: a.authorName }, tags: a.tags, image: a.imageUrl ? { url: a.imageUrl, altText: a.imageAlt } : null, seo: { title: a.seoTitle, description: a.seoDescription } });
    }
    return missing();
  };
  // The org in the path is a routing hint: the grant is found only by an unexpired token stored for that org, read bound to it.
  app.get("/content/preview/:orgId", c => (ORG.test(c.req.param("orgId")) ? withOrg(c.req.param("orgId"), () => read(c)) : read(c)));
}
