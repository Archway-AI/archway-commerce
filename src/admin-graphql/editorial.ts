// Admin content reads include drafts. The storefront applies its own publication policy.
import { and, eq, not, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { pageInput, required, UserError } from "../admin/input.ts";
import { articleBlogJoin, publicPage } from "../catalog/editorial-query.ts";
import { articleInput, articlePatch, blogInput, blogPatch, redirectOptions, updateFields } from "../content/editorial.ts";
import { articles, blogs, metafields, pages } from "../db/schema.ts";
import { gid, iso } from "../format.ts";
import type { ActionName } from "../governance/actions.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { metafieldNode } from "./catalog-metafield-query.ts";
import { countResult, type CountArgs, type SearchPageArgs } from "./connections.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { checkInputSize, encodeAdminCursor, paginate, paginateInSql, type PageArgs, type PageSort } from "./paging.ts";
import { anyTextMatches, dateMatches, idMatches, searchInSql, tagMatches, textMatches } from "./sql-search.ts";
import { translationQueryResolvers } from "./translations.ts";

type Resolver = (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown;
const tables = { Page: pages, Blog: blogs, Article: articles };
type Kind = keyof typeof tables;
type Row = typeof pages.$inferSelect | typeof blogs.$inferSelect | typeof articles.$inferSelect;

function invalid(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function byId(ctx: AdminGraphqlCtx, kind: Kind, id: string) {
  const key = parseTypedGid(id, kind);
  const table = tables[kind];
  if (!key) return sql`false`;
  return and(eq(table.orgId, ctx.orgId), key.kind === "uuid" ? eq(table.id, key.id) : eq(table.legacyId, key.legacyId))!;
}

function fields(ctx: AdminGraphqlCtx, kind: Kind, row: Row) {
  const id = gid(kind, row.legacyId);
  const ownerType = { Article: "ARTICLE", Blog: "BLOG", Page: "PAGE" } as const;
  // No app owner mapping exists for these resources. Exclude app-reserved namespaces even in direct lookups.
  const scope = and(eq(metafields.orgId, ctx.orgId), eq(metafields.ownerType, ownerType[kind]), eq(metafields.ownerId, row.id),
    sql`${metafields.namespace} not like 'app--%' and ${metafields.namespace} not like '$app%'`)!;
  return {
    __typename: kind, id, title: row.title, handle: row.handle, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
    defaultCursor: encodeAdminCursor(kind, String(row.legacyId)),
    metafield: async ({ namespace, key }: { namespace?: string | null; key: string }) => {
      if (!namespace) return null;
      const [field] = await ctx.db.select().from(metafields).where(and(scope, eq(metafields.namespace, namespace), eq(metafields.key, key)));
      return field ? metafieldNode(field) : null;
    },
    metafields: (args: PageArgs & { namespace?: string | null; keys?: string[] | null }) => {
      if (args.keys != null) checkInputSize("keys", args.keys.length);
      const keys = args.keys?.map((value) => {
        const at = value.indexOf(".");
        if (at < 1) invalid("Metafield keys must be qualified by namespace.");
        return and(eq(metafields.namespace, value.slice(0, at)), eq(metafields.key, value.slice(at + 1)));
      });
      const filter = and(scope, args.namespace == null ? undefined : eq(metafields.namespace, args.namespace),
        keys ? or(...keys) ?? sql`false` : undefined);
      return paginateInSql(ctx.db, metafields, "Metafield", scope, filter, { columns: [metafields.legacyId] }, args, metafieldNode);
    },
    translations: async (args: { locale: string; marketId?: string | null }) => {
      const resource = await translationQueryResolvers.translatableResource(null, { resourceId: id }, ctx) as
        { translations: (input: typeof args) => Promise<unknown[]> } | null;
      return resource?.translations(args) ?? [];
    },
  };
}

function pageNode(ctx: AdminGraphqlCtx, row: typeof pages.$inferSelect) {
  return {
    ...fields(ctx, "Page", row), body: row.bodyHtml, bodySummary: row.bodySummary, templateSuffix: row.templateSuffix,
    isPublished: row.published && (!row.publishedAt || row.publishedAt <= new Date()),
    publishedAt: row.publishedAt && iso(row.publishedAt),
  };
}

function blogNode(ctx: AdminGraphqlCtx, row: typeof blogs.$inferSelect) {
  const scope = and(eq(articles.orgId, ctx.orgId), eq(articles.blogId, row.id))!;
  return {
    ...fields(ctx, "Blog", row),
    articles: (args: PageArgs) => articleList(ctx, args, scope),
    articlesCount: (args: CountArgs) => editorialCount(ctx, articles, scope, args),
    tags: () => tags(ctx, scope),
  };
}

function articleNode(ctx: AdminGraphqlCtx, row: typeof articles.$inferSelect) {
  return {
    ...fields(ctx, "Article", row), body: row.contentHtml, summary: row.excerpt, tags: row.tags,
    author: row.authorName ? { name: row.authorName } : null,
    blog: () => once(ctx, `editorial-blog:${row.blogId}`, () => readNode(ctx, "Blog", gid("Blog", row.blogId))),
    isPublished: row.publishedAt !== null && row.publishedAt <= new Date(),
    publishedAt: row.publishedAt && iso(row.publishedAt),
    image: row.imageUrl ? {
      id: row.imageLegacyId == null ? null : gid("Image", row.imageLegacyId),
      url: row.imageUrl, altText: row.imageAlt, width: row.imageWidth, height: row.imageHeight,
    } : null,
  };
}

async function readNode(ctx: AdminGraphqlCtx, kind: Kind, id: string): Promise<Record<string, unknown> | null> {
  const filter = byId(ctx, kind, id);
  if (kind === "Page") {
    const [row] = await ctx.db.select().from(pages).where(filter);
    return row ? pageNode(ctx, row) : null;
  }
  if (kind === "Blog") {
    const [row] = await ctx.db.select().from(blogs).where(filter);
    return row ? blogNode(ctx, row) : null;
  }
  const [row] = await ctx.db.select().from(articles).where(filter);
  return row ? articleNode(ctx, row) : null;
}

export async function resolveEditorialNode(ctx: AdminGraphqlCtx, id: string) {
  const kind = parseAdminGid(id)?.type;
  return kind === "Page" || kind === "Article" || kind === "Blog" ? readNode(ctx, kind, id) : null;
}

const blogTitle = sql`(select ${blogs.title} from ${blogs} where ${articleBlogJoin})`;

function search(kind: Kind, query?: string | null) {
  const table = tables[kind];
  const text: SQLWrapper[] = [table.title, table.handle];
  if (kind === "Article") text.push(articles.contentHtml, articles.excerpt, articles.authorName);
  if (kind === "Page") text.push(pages.bodyHtml);
  return searchInSql(query, (field, op, value, prefix) => {
    switch (field) {
      case "id": return idMatches(table.legacyId, table.id, value, kind, op);
      case "handle": return textMatches(table.handle, value, prefix, true);
      case "title": return textMatches(table.title, value, prefix);
      case "created_at": return dateMatches(table.createdAt, op, value);
      case "updated_at": return dateMatches(table.updatedAt, op, value);
    }
    if (kind === "Blog") return undefined;
    if (field === "published_at") return dateMatches(table.publishedAt, op, value);
    if (field === "published_status") {
      const live = kind === "Page" ? publicPage : sql`(${articles.publishedAt} <= now()) is true`;
      switch (value.toLowerCase()) {
        case "visible": case "published": return live;
        case "hidden": case "unpublished": return not(live);
        case "scheduled": return and(kind === "Page" ? eq(pages.published, true) : undefined, sql`${table.publishedAt} > now()`);
      }
    }
    if (kind !== "Article") return undefined;
    switch (field) {
      case "author": return textMatches(articles.authorName, value, prefix, true);
      case "blog_title": return textMatches(blogTitle, value, prefix);
      case "blog_id": return sql`exists (select 1 from ${blogs} where ${articleBlogJoin}
        and ${idMatches(blogs.legacyId, blogs.id, value, "Blog", op)})`;
      case "tag": return tagMatches(articles.tags, value, prefix);
      case "tag_not": return not(tagMatches(articles.tags, value, prefix));
    }
  }, (value, prefix) => anyTextMatches(text, value, prefix));
}

function sort(kind: Kind, key?: string | null): PageSort {
  const table = tables[kind];
  let column: SQLWrapper;
  switch (key ?? "ID") {
    case "ID": return { columns: [table.legacyId] };
    case "TITLE": column = sql`lower(${table.title})`; break;
    case "HANDLE": column = table.handle; break;
    case "AUTHOR": column = sql`lower(${articles.authorName})`; break;
    case "BLOG_TITLE": column = sql`lower(${blogTitle})`; break;
    case "CREATED_AT": column = table.createdAt; break;
    case "UPDATED_AT": column = table.updatedAt; break;
    case "PUBLISHED_AT": column = sql`coalesce(${table.publishedAt}, '-infinity'::timestamptz)`; break;
    default: invalid(`Unsupported ${kind} sort key.`);
  }
  return { columns: [column, table.legacyId] };
}

function articleList(ctx: AdminGraphqlCtx, args: SearchPageArgs, scope = eq(articles.orgId, ctx.orgId)) {
  return paginateInSql(ctx.db, articles, "Article", scope, and(scope, search("Article", args.query)), sort("Article", args.sortKey), args,
    (row) => articleNode(ctx, row));
}

async function editorialCount(ctx: AdminGraphqlCtx, table: typeof tables[Kind], filter: SQL, args: CountArgs) {
  const { limit = 10_000 } = args;
  if (limit != null && limit < 0) invalid("Count limit must be non-negative.");
  const rows = ctx.db.select({ id: table.id }).from(table).where(filter);
  if (limit != null) rows.limit(limit + 1);
  const [result] = await ctx.db.select({ count: sql<number>`count(*)`.mapWith(Number) }).from(rows.as("matching"));
  return countResult(result.count, args);
}

async function tags(ctx: AdminGraphqlCtx, scope: SQL, args?: { sort?: string | null; limit: number }) {
  if (args && args.limit < 0) invalid("Tag limit must be non-negative.");
  const order = args?.sort === "POPULAR" ? sql`count(distinct ${articles.id}) desc,` : sql``;
  const limit = args ? sql`limit ${args.limit}` : sql``;
  const rows = await ctx.db.execute<{ tag: string }>(sql`select tag from ${articles}
    cross join lateral unnest(${articles.tags}) as tags(tag) where ${scope}
    group by tag order by ${order} lower(tag), tag ${limit}`);
  return rows.rows.map((row) => row.tag);
}

export const editorialQueryResolvers: Record<string, Resolver> = {
  article: (_p, { id }, ctx) => readNode(ctx, "Article", id),
  blog: (_p, { id }, ctx) => readNode(ctx, "Blog", id),
  page: (_p, { id }, ctx) => readNode(ctx, "Page", id),
  articles: (_p, args, ctx) => articleList(ctx, args),
  blogs: (_p, args, ctx) => {
    const scope = eq(blogs.orgId, ctx.orgId);
    return paginateInSql(ctx.db, blogs, "Blog", scope, and(scope, search("Blog", args.query)), sort("Blog", args.sortKey), args,
      (row) => blogNode(ctx, row));
  },
  pages: (_p, args, ctx) => {
    if (args.savedSearchId != null) invalid("Saved searches are unavailable for pages.");
    const scope = eq(pages.orgId, ctx.orgId);
    return paginateInSql(ctx.db, pages, "Page", scope, and(scope, search("Page", args.query)), sort("Page", args.sortKey), args,
      (row) => pageNode(ctx, row));
  },
  pagesCount: (_p, args, ctx) => editorialCount(ctx, pages, eq(pages.orgId, ctx.orgId), args),
  blogsCount: (_p, args, ctx) => editorialCount(ctx, blogs, and(eq(blogs.orgId, ctx.orgId), search("Blog", args.query))!, args),
  articleTags: (_p, args, ctx) => tags(ctx, eq(articles.orgId, ctx.orgId), args),
  articleAuthors: async (_p, args, ctx) => {
    const authors = await ctx.db.selectDistinct({ name: articles.authorName }).from(articles)
      .where(and(eq(articles.orgId, ctx.orgId), sql`${articles.authorName} <> ''`)).orderBy(articles.authorName);
    return paginate("ArticleAuthor", authors, (a) => a.name, args);
  },
};

type Operation = "create" | "update" | "delete";
type Input = { id?: string; blog?: Params; article?: Params; page?: Params };
const names = { Article: "article", Blog: "blog", Page: "page" } as const;

function prepare(kind: Kind, operation: Operation, body: Params, args: Input): ActionName {
  const name = names[kind];
  if (operation === "delete") return `cm.${name}.delete`;
  if (operation === "update" && !Object.keys(body).some((key) => key !== "redirectNewHandle" && key !== "redirectArticles")) {
    throw new UserError(400, "Give at least one field to change", { field: name });
  }
  if (kind === "Page") {
    const page = pageInput(body);
    if (operation === "create") {
      required(page.title, "title");
      return "cm.page.create";
    }
    if (page.published === false) return "cm.content.unpublish";
    if (page.published === true || page.publishDate !== undefined) return "cm.content.publish";
    return "cm.page.update";
  }
  if (kind === "Article") {
    if (args.blog != null) throw new UserError(400, "Use an existing blogId. Creating a blog with an article is unsupported.",
      { field: "blog", code: body.blogId == null ? "INVALID" : "AMBIGUOUS_BLOG" });
    if (body.blogId != null) {
      const blog = parseTypedGid(String(body.blogId), "Blog");
      if (!blog) throw new UserError(400, "Expected a Blog ID", { field: "blogId" });
      body.blogId = blog.kind === "uuid" ? blog.id : gid("Blog", blog.legacyId);
    } else if (operation === "create") {
      throw new UserError(400, "Give the blog ID for this article", { field: "blogId", code: "BLOG_REFERENCE_REQUIRED" });
    }
    if (operation === "create" && !(body.author as Params)?.name) {
      throw new UserError(400, "Give the author's name", { field: "author.name", code: "AUTHOR_FIELD_REQUIRED" });
    }
  }
  if (operation === "create") {
    if (kind === "Article") articleInput(body);
    else blogInput(body);
    return kind === "Article" ? "cm.article.create" : "cm.blog.create";
  }
  updateFields(names[kind], body);
  redirectOptions(body);
  if (kind === "Blog") {
    blogPatch(body);
    return "cm.blog.update";
  }
  const { publishedAt } = articlePatch(body);
  if (publishedAt === undefined) return "cm.article.update";
  return publishedAt === null || publishedAt > new Date() ? "cm.article.unpublish" : "cm.article.publish";
}

async function target(ctx: AdminGraphqlCtx, kind: Kind, id: string, action: ActionName, body: Params) {
  const table = tables[kind];
  const [row] = await ctx.db.select({
    id: table.id, expectedVersion: table.version, live: kind === "Page" ? publicPage : sql`false`,
  }).from(table).where(byId(ctx, kind, id));
  if (!row) throw new UserError(404, `${kind} not found`, { field: "id" });
  // The native page unpublish action forces published=false. A scheduled replacement would otherwise
  // take a live page offline under the less restrictive publish policy.
  if (action === "cm.content.publish" && row.live && typeof body.publishDate === "string" && new Date(body.publishDate) > new Date()) {
    throw new UserError(400, "Unpublish the live page before scheduling it", { field: "publishDate", code: "INVALID_PUBLISH_DATE" });
  }
  return { id: row.id, expectedVersion: row.expectedVersion };
}

function mutation(kind: Kind, operation: Operation): Resolver {
  const name = names[kind], deleting = operation === "delete";
  const field = [deleting ? "id" : name];
  const result = deleting ? `deleted${kind}Id` : name;
  const allowedCodes = new Set(["PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
  if (operation !== "create" || kind === "Article") allowedCodes.add("NOT_FOUND");
  if (!deleting) {
    for (const code of ["INVALID", "BLANK", "TOO_LONG"]) allowedCodes.add(code);
    if (kind !== "Blog") for (const code of ["INVALID_PUBLISH_DATE", "TAKEN"]) allowedCodes.add(code);
    if (kind === "Article") {
      allowedCodes.add("AMBIGUOUS_BLOG");
      if (operation === "create") {
        allowedCodes.add("AUTHOR_FIELD_REQUIRED");
        allowedCodes.add("BLOG_REFERENCE_REQUIRED");
      }
    }
  }
  const fallbackCode = deleting ? "GOVERNANCE_DENIED" : "INVALID";
  const failed = (errors: { field: string[] | null; message: string; code?: string }[]) => ({
    [result]: null,
    userErrors: errors.map((error) => {
      const path = error.field ?? field;
      const code = path[0] === "publishDate" ? "INVALID_PUBLISH_DATE" : error.code;
      return { ...error, code, field: path[0] === "id" || path[0] === name || path[0] === "blog" ? path : [name, ...path] };
    }),
  });
  return async (_parent, args: Input, ctx) => {
    try {
      const digest = paramsDigest(args);
      const body = { ...args[name] };
      let action = prepare(kind, operation, body, args);
      let prior = await findPriorGovRequest(ctx, action);
      // A scheduled publication may have gone live between the first request and a retry.
      if (!prior && action === "cm.article.publish" && body.publishDate != null) {
        const scheduled = await findPriorGovRequest(ctx, "cm.article.unpublish");
        if (scheduled?.graphqlDigest === digest) {
          action = "cm.article.unpublish";
          prior = scheduled;
        }
      }
      const params = prior?.graphqlDigest === digest ? prior : {
        graphqlDigest: digest, body,
        ...(kind === "Page" && operation === "update" ? { kind: "page" } : {}),
        ...(args.id != null ? await target(ctx, kind, args.id, action, body) : {}),
      };
      const ran = await runGoverned(ctx, action, params, { field, allowedCodes, fallbackCode });
      if (!ran.ok) return failed(ran.userErrors);
      const saved = shownBody(ran.result) as { id: string; legacyId: number };
      if (deleting) return { [result]: gid(kind, saved.legacyId), userErrors: [] };
      if (kind === "Blog") ctx.memo.delete(`editorial-blog:${saved.id}`);
      return { [result]: await readNode(ctx, kind, gid(kind, saved.id)), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, field, allowedCodes, fallbackCode);
      if (!errors) throw error;
      return failed(errors);
    }
  };
}

export const editorialMutationResolvers = {
  articleCreate: mutation("Article", "create"), articleUpdate: mutation("Article", "update"), articleDelete: mutation("Article", "delete"),
  blogCreate: mutation("Blog", "create"), blogUpdate: mutation("Blog", "update"), blogDelete: mutation("Blog", "delete"),
  pageCreate: mutation("Page", "create"), pageUpdate: mutation("Page", "update"), pageDelete: mutation("Page", "delete"),
};
