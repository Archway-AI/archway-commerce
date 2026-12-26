import { inboundGid } from "../format.ts";
import { and, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { userError } from "../admin/input.ts";
import type { Db, Tx } from "../db/client.ts";
import { govRequests, orderEdits, orders } from "../db/schema.ts";
import { idempotencyKeyOf } from "../governance/http.ts";
import { orderRefMatch } from "./holds.ts";
import { currentTotal } from "./edit.ts";

export function manualPaymentRefusal(order: typeof orders.$inferSelect) {
  if (!order.manualPayment) return "Only manual-payment orders can be marked as paid.";
  if (order.status === "cancelled" || order.financialStatus !== "pending" || order.capturedMinor !== 0n || order.holdReason) {
    return "The order cannot accept a manual payment in its current state.";
  }
  return null;
}

export async function manualAmount(db: Db | Tx, order: typeof orders.$inferSelect) {
  const refusal = manualPaymentRefusal(order);
  if (refusal) throw userError(409, ["id"], refusal, "INVALID");
  const edits = await db.select({ priceDifferenceMinor: orderEdits.priceDifferenceMinor }).from(orderEdits)
    .where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id)));
  const outstanding = currentTotal(order, edits);
  if (outstanding <= 0n) throw userError(409, ["id"], "The order has no outstanding balance.", "INVALID");
  return outstanding;
}

export function registerManualPaymentRoutes(app: Hono, kit: AdminKit) {
  app.post(`${kit.org}/orders/:idOrNumber/mark-as-paid`, kit.write("cm.order.mark_as_paid", async (orgId, body, c) => {
    const match = orderRefMatch(c.req.param("idOrNumber") ?? "");
    const [order] = match ? await kit.db.select().from(orders).where(and(eq(orders.orgId, orgId), match)) : [];
    if (!order) throw userError(404, ["id"], "Order not found.", "NOT_FOUND");
    if (body.id !== undefined && ![order.id, String(order.number), String(order.legacyId), `gid://shopify/Order/${order.legacyId}`].includes(inboundGid(String(body.id)))) {
      throw userError(400, ["id"], "The order ID must match the order in the path.", "INVALID");
    }
    // Replay the amount that key requested (from anyone of the shop), even if that payment has since closed the balance.
    const [prior] = c.req.header("idempotency-key") ? await kit.db.select({ amount: sql<string>`${govRequests.params}->>'amountMinor'` }).from(govRequests).where(and(
      eq(govRequests.orgId, orgId),
      eq(govRequests.action, "cm.order.mark_as_paid"), eq(govRequests.idempotencyKey, idempotencyKeyOf(c)), sql`${govRequests.params}->>'id' = ${order.id}`,
    )) : [];
    const amountMinor = prior?.amount ?? (await manualAmount(kit.db, order)).toString();
    return { id: order.id, amountMinor };
  }));
}
