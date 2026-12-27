// Queues one triggered notification (src/email/topics.ts TRIGGERED_TOPICS) in the caller's transaction. Kept apart from src/email/triggers.ts
// and src/email/deliver.ts so the customer and gift card code can queue a notice without importing the deliverer.
import { randomUUIDv7 } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { subtractMinor } from "../money/money.ts";
import { draftOrders, orderPaymentSchedules, orders, outbox } from "../db/schema.ts";
import type { TRIGGERED_TOPICS } from "./topics.ts";

export type TriggeredTopic = (typeof TRIGGERED_TOPICS)[number];

/** `payload` carries ids and staff-written text only; the recipient is read from the order, customer or gift card when the row is sent. */
export async function queueNotice(tx: Tx, orgId: string, topic: TriggeredTopic, payload: Record<string, unknown>, delivery?: { emailRecipient?: string }): Promise<string> {
  const id = randomUUIDv7();
  await tx.insert(outbox).values({ orgId, id, topic, payload, ...(delivery?.emailRecipient ? { emailRecipient: delivery.emailRecipient } : {}) });
  return id;
}

/** Re-read when the request is approved and again at delivery. Never fall back from a retired schedule to another balance. */
export async function reminderBalance(db: Queryable, order: typeof orders.$inferSelect, scheduleId?: string, now = new Date()) {
  if (order.status === "cancelled") return null;
  const terms = order.manualPaymentTerms;
  if (terms) {
    if ((scheduleId !== undefined && terms.id !== scheduleId) || terms.completedAt || !terms.dueAt) return null;
    // Checkout also queues notices. Loading the order editing graph while it initializes would create an import cycle.
    const { manualAmount } = await import("../orders/manual-payment.ts");
    try {
      const amount = await manualAmount(db, order);
      return { amount, dueAt: terms.dueAt, revision: terms.updatedAt, paymentUrl: null };
    } catch (error) {
      if (error instanceof WriteError) return null;
      throw error;
    }
  }
  if (scheduleId === undefined) {
    if (order.financialStatus !== "pending") return null;
    const amount = subtractMinor(order.totalMinor, order.capturedMinor);
    return amount > 0n ? { amount, dueAt: null, revision: null, paymentUrl: null } : null;
  }
  if ((order.financialStatus !== "partially_paid" && order.financialStatus !== "pending") || order.holdReason) return null;
  const [schedule] = await db.select().from(orderPaymentSchedules)
    .where(and(eq(orderPaymentSchedules.orgId, order.orgId), eq(orderPaymentSchedules.orderId, order.id)))
    .orderBy(desc(orderPaymentSchedules.createdAt)).limit(1);
  if (!schedule || !schedule.dueAt || schedule.id !== scheduleId || schedule.paymentIntentId || schedule.currency !== order.currency ||
      schedule.amountMinor <= 0n || (schedule.status !== "pending" && schedule.status !== "overdue")) return null;
  const { activeBalanceLink, balanceSessionProcessing } = await import("../orders/deferred-balance.ts");
  if (balanceSessionProcessing(schedule)) return null;
  return {
    amount: schedule.amountMinor, dueAt: schedule.dueAt.toISOString(),
    revision: schedule.updatedAt.toISOString(), paymentUrl: activeBalanceLink(schedule, now),
  };
}

/** The pay link of the draft order that made this order, when it has one. */
export async function paymentLinkOf(tx: Pick<Tx, "select">, orgId: string, orderId: string): Promise<string | null> {
  const [draft] = await tx.select({ url: draftOrders.paymentUrl }).from(draftOrders)
    .where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.completedOrderId, orderId)));
  return draft?.url ?? null;
}

