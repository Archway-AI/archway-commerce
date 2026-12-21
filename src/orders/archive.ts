// Close (archive) and reopen an order: Shopify's orderClose and orderOpen. Closing moves the order out of the open list; it moves no money and no stock.
// A cancelled order is already out of the open list, and the status column holds one word, so it cannot be closed.
import { and, eq, sql } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { orders } from "../db/schema.ts";
import { readCheckoutSettings } from "../shop/preferences.ts";
import { lockOrder, orderPayload, queueEvent } from "./common.ts";
import type { OrderRow } from "./common.ts";

/** Settings > Checkout, "automatically archive": closes an order that is open, paid and fulfilled when the shop asks for it. Returns the order as it is now. */
export async function archiveWhenDone(tx: Tx, order: OrderRow, now: Date): Promise<OrderRow> {
  if (order.status !== "open" || order.financialStatus !== "paid" || order.fulfillmentStatus !== "fulfilled") return order;
  if (!(await readCheckoutSettings(tx, order.orgId)).autoArchive) return order;
  return setOrderOpen(tx, order.orgId, order.id, false, now);
}

/** Idempotent: closing a closed order, or opening an open one, changes nothing and queues no event. */
export async function setOrderOpen(tx: Tx, orgId: string, ref: string, open: boolean, now: Date): Promise<OrderRow> {
  const order = await lockOrder(tx, orgId, ref);
  if (order.status === "cancelled") throw userError(409, ["id"], `order #${order.number} is cancelled`, "INVALID");
  const status = open ? "open" : "closed";
  if (order.status === status) return order;
  const [after] = await tx.update(orders).set({ status, updatedAt: now, version: sql`${orders.version} + 1` }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
  await queueEvent(tx, orgId, "orders/updated", orderPayload(after, { closed_at: open ? null : now.toISOString() }));
  return after;
}
