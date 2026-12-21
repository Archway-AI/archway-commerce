// Scheduled publishing (/internal/cron/publish-scheduled): a product, collection, page, blog or article whose publish time was in the future when it was written
// and has now passed becomes visible in the Storefront API by itself (the reads compare published_at with now()), but the storefront's page caches
// do not know. This tells it, with the same webhook rows a write queues, so it revalidates the item's tags.
//
// Which items: those whose published_at is within the last two days, passed, and after their last write (with five seconds of tolerance for catalog writes). An item
// published at the moment it was written (published_at = that write's time) was announced by the write itself and is skipped. Each go-live is
// announced once: cm__publish_announcements is keyed by item and publish time, and the row and the outbox event commit together.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { articleBlogJoin, publicArticle, publicBlog, publicPage } from "../catalog/editorial-query.ts";
import type { Db } from "../db/client.ts";
import { boundTo } from "../db/org-scope.ts";
import { withTx } from "../db/client.ts";
import { articles, blogs, collections, outbox, pages, products, publishAnnouncements } from "../db/schema.ts";
import { gid } from "../format.ts";
import type { StorefrontTopic } from "../webhooks/outbox.ts";
import { logger } from "./log.ts";

/** How far back a passed publish time is still announced, so a scheduler that was down for a day catches up and an old backlog is not replayed. */
export const ANNOUNCE_WINDOW_HOURS = 48;

type Kind = (typeof publishAnnouncements.$inferSelect)["resourceType"];
type Due = { orgId: string; id: string; legacyId: string; handle: string; title: string; publishedAt: Date; blogHandle?: string };

/** The topic a go-live is announced as, and the Shopify type behind the `admin_graphql_api_id`. A product entering sale is `products/create` as a status change to active is (src/admin/catalog.ts). */
const ANNOUNCE: Record<Kind, { topic: StorefrontTopic; type: string }> = {
  product: { topic: "products/create", type: "Product" },
  collection: { topic: "collections/update", type: "Collection" },
  page: { topic: "pages/update", type: "Page" },
  blog: { topic: "blogs/update", type: "Blog" },
  article: { topic: "articles/update", type: "Article" },
};

const due = (db: Db, kind: Kind, now: Date, onlyOrgId?: string) => {
  const since = new Date(now.getTime() - ANNOUNCE_WINDOW_HOURS * 3600_000);
  const table = { product: products, collection: collections, page: pages, blog: blogs, article: articles }[kind];
  const live = { product: eq(products.status, "active"), collection: undefined, page: publicPage, blog: publicBlog, article: publicArticle }[kind];
  const writtenAt = kind === "product" || kind === "collection"
    ? sql`${table.updatedAt} + interval '5 seconds'`
    : sql`greatest(${table.createdAt}, ${table.updatedAt})`;
  const blogHandle = kind === "article" ? sql`, ${blogs.handle} as blog_handle` : sql``;
  const join = kind === "article" ? sql`inner join ${blogs} on ${articleBlogJoin}` : sql``;
  const eligible = and(
    sql`${table.publishedAt} <= ${now} and ${table.publishedAt} > ${since} and ${table.publishedAt} > ${writtenAt}`,
    live,
    onlyOrgId ? eq(table.orgId, onlyOrgId) : undefined,
  );
  return db.execute<{ org_id: string; id: string; legacy_id: string; handle: string; title: string; published_at: Date; blog_handle?: string }>(sql`
    select ${table.orgId}, ${table.id}, ${table.legacyId}, ${table.handle}, ${table.title}, ${table.publishedAt}${blogHandle}
    from ${table} ${join}
    where ${eligible}
      and not exists (select 1 from ${publishAnnouncements} a where a.org_id = ${table.orgId} and a.resource_type = ${kind} and a.resource_id = ${table.id} and a.published_at = ${table.publishedAt})
    order by ${table.publishedAt}, ${table.id} limit 500`);
};

export type PublishJobResult = { announced: number; failed: number };

/** Bound to `onlyOrgId` when it names one shop (org-scope.ts boundTo). */
export function announceScheduledPublishing(db: Db, now = new Date(), onlyOrgId?: string, deadline = Infinity): Promise<PublishJobResult> {
  return boundTo(onlyOrgId, () => announceScheduledPublishingOnce(db, now, onlyOrgId, deadline));
}

async function announceScheduledPublishingOnce(db: Db, now: Date, onlyOrgId: string | undefined, deadline: number): Promise<PublishJobResult> {
  const result: PublishJobResult = { announced: 0, failed: 0 };
  for (const kind of Object.keys(ANNOUNCE) as Kind[]) {
    if (Date.now() >= deadline) break;
    const { rows } = await due(db, kind, now, onlyOrgId);
    for (const r of rows) {
      if (Date.now() >= deadline) return result;
      const item: Due = { orgId: r.org_id, id: r.id, legacyId: r.legacy_id, handle: r.handle, title: r.title, publishedAt: new Date(r.published_at), blogHandle: r.blog_handle };
      try {
        const announced = await withTx(db, async (tx) => {
          const [fresh] = await tx.insert(publishAnnouncements).values({ orgId: item.orgId, resourceType: kind, resourceId: item.id, publishedAt: item.publishedAt }).onConflictDoNothing().returning({ id: publishAnnouncements.resourceId });
          if (!fresh) return false; // another run announced it first
          const { topic, type } = ANNOUNCE[kind];
          await tx.insert(outbox).values({
            orgId: item.orgId, id: randomUUIDv7(), topic,
            payload: { id: Number(item.legacyId), handle: item.handle, title: item.title, admin_graphql_api_id: gid(type, BigInt(item.legacyId)), ...(item.blogHandle ? { blog_handle: item.blogHandle } : {}), published_at: item.publishedAt.toISOString() },
          });
          return true;
        }, { orgId: item.orgId });
        if (announced) result.announced++;
      } catch (error) {
        result.failed++;
        logger.error("publish.announce_failed", error, { orgId: item.orgId, kind, id: item.id });
      }
    }
  }
  return result;
}
