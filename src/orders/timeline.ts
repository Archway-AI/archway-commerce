import type { Hono } from "hono";
import { sql } from "drizzle-orm";
import { UserError, WriteError } from "../admin/input.ts";
import { credentialOf } from "../governance/auth.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Executors } from "../governance/run.ts";
import { orderComments, outbox } from "../db/schema.ts";
import { findOrder, lockOrder, queueEvent } from "./common.ts";

function commentMessage(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 5000 || value.includes("\0")) {
    throw new UserError(400, "message must contain 1 to 5000 characters", { field: "message" });
  }
  return value.trim();
}

export function registerTimelineRoutes(app: Hono, kit: AdminKit) {
  const path = kit.org + "/orders/:idOrNumber";
  app.post(path + "/comments", kit.write("cm.order.comment_add", async (orgId, body, c) => {
    // The author is the requester: the shared admin token stands for no one, so it cannot write a comment.
    if (credentialOf(c).sharedToken) throw new WriteError(403, "a comment is written by a person: the shared admin token stands for no one");
    const message = commentMessage(body.message);
    const order = await findOrder(kit.db, orgId, c.req.param("idOrNumber") ?? "");
    return { idOrNumber: order.id, message };
  }));
  app.get(path + "/timeline", kit.read(async (db, orgId, c) => {
    const order = await findOrder(db, orgId, c.req.param("idOrNumber") ?? "");
    const { rows } = await db.execute<{ id: string; createdAt: string; [key: string]: unknown }>(sql`
      select id, 'event' as kind, topic, null as message, null as author, created_at as "createdAt"
      from ${outbox}
      where org_id = ${orgId} and base.cm_timeline_order_id(topic, payload) = ${order.legacyId.toString()}
      union all
      select id, 'comment', null, message, author, created_at from ${orderComments}
      where org_id = ${orgId} and order_id = ${order.id}
      order by "createdAt", id
    `);
    return { timeline: rows.map((row) => ({ ...row, createdAt: new Date(row.createdAt).toISOString() })) };
  }));
}

export function timelineExecutors(write: Write): Executors {
  return {
    "cm.order.comment_add": (ctx, params) => write(201, async (tx, orgId, p, requestId) => {
      const order = await lockOrder(tx, orgId, String(p.idOrNumber));
      const [comment] = await tx.insert(orderComments).values({
        orgId, orderId: order.id, id: requestId, message: commentMessage(p.message), author: ctx.requester.display,
      }).returning();
      await queueEvent(tx, orgId, "orders/comment_added", { id: order.legacyId.toString(), comment_id: comment.id });
      return { comment: { id: comment.id, kind: "comment", topic: null, message: comment.message, author: comment.author, createdAt: comment.createdAt.toISOString() } };
    })(ctx, params),
  };
}
