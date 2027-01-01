// Order timeline comments, as the order page lists them. Write via POST orders/:order/comments {message} (cm.order.comment_add,
// src/orders/timeline.ts), which stores the requester's name as the author and queues orders/comment_added. This is the paged read the rebuilt
// admin order page uses: GET orders/:order/comments?first=&after=, oldest first, in Shopify's CommentEvent shape {author, message, createdAt}.
import { and, asc, eq, gt } from "drizzle-orm";
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { pageArgs, pageOf } from "../admin/paging.ts";
import { withReadOnlyOrgTx } from "../db/client.ts";
import { orderComments } from "../db/schema.ts";
import { findOrder } from "./common.ts";

const present = (r: typeof orderComments.$inferSelect) => ({ id: r.id, orderId: r.orderId, author: { name: r.author }, message: r.message, createdAt: r.createdAt });

export function registerCommentRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, read } = kit;
  app.get(`${org}/orders/:idOrNumber/comments`, read((_db, orgId, c) => withReadOnlyOrgTx(db, orgId, async () => {
    const order = await findOrder(db, orgId, c.req.param("idOrNumber") ?? "");
    const { limit, after } = pageArgs(c);
    const t = orderComments;
    const rows = await db.select().from(t).where(and(eq(t.orgId, orgId), eq(t.orderId, order.id), after ? gt(t.id, after) : undefined)).orderBy(asc(t.id)).limit(limit + 1);
    const { items, pageInfo } = pageOf(rows, limit);
    return { comments: items.map(present), pageInfo };
  })));
}
