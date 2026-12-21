import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { articles, blogs, pages } from "../db/schema.ts";
import { articleBlogJoin, publicArticle, publicBlog, publicPage } from "./editorial-query.ts";

export type EditorialResource = "Article" | "Blog" | "Page";

export function editorialResource(topic: string): EditorialResource | undefined {
  if (topic.startsWith("articles/")) return "Article";
  if (topic.startsWith("blogs/")) return "Blog";
  if (topic.startsWith("pages/")) return "Page";
}

type PublicFields = { title: string; handle: string; publishedAt: Date | null; blogHandle?: string };

export async function publicEditorialFields(db: Db, orgId: string, resource: EditorialResource, id: unknown): Promise<PublicFields | undefined> {
  if (typeof id !== "number" && typeof id !== "string") return;
  const decimal = String(id);
  if (!/^\d{1,19}$/.test(decimal)) return;
  const legacyId = BigInt(decimal);
  if (legacyId > 9223372036854775807n) return;

  if (resource === "Article") {
    const [row] = await db.select({ title: articles.title, handle: articles.handle, publishedAt: articles.publishedAt, blogHandle: blogs.handle })
      .from(articles).innerJoin(blogs, articleBlogJoin)
      .where(and(eq(articles.orgId, orgId), eq(articles.legacyId, legacyId), publicArticle));
    return row;
  }
  const table = resource === "Blog" ? blogs : pages;
  const [row] = await db.select({ title: table.title, handle: table.handle, publishedAt: table.publishedAt }).from(table)
    .where(and(eq(table.orgId, orgId), eq(table.legacyId, legacyId), resource === "Blog" ? publicBlog : publicPage));
  return row;
}
