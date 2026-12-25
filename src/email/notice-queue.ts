// Queues one triggered notification (src/email/topics.ts TRIGGERED_TOPICS) in the caller's transaction. Kept apart from src/email/triggers.ts
// and src/email/deliver.ts so the customer and gift card code can queue a notice without importing the deliverer.
import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { subtractMinor } from "../money/money.ts";
import { draftOrders, orders, outbox } from "../db/schema.ts";
import type { TRIGGERED_TOPICS } from "./topics.ts";

export type TriggeredTopic = (typeof TRIGGERED_TOPICS)[number];

/** `payload` carries ids and staff-written text only; the recipient is read from the order, customer or gift card when the row is sent. */
export async function queueNotice(tx: Tx, orgId: string, topic: TriggeredTopic, payload: Record<string, unknown>, delivery?: { emailRecipient?: string }): Promise<string> {
  const id = randomUUIDv7();
  await tx.insert(outbox).values({ orgId, id, topic, payload, ...(delivery?.emailRecipient ? { emailRecipient: delivery.emailRecipient } : {}) });
  return id;
}

/** What is still owed on an order that waits for payment; 0 for anything else. */
export const outstandingOf = (order: Pick<typeof orders.$inferSelect, "financialStatus" | "status" | "totalMinor" | "capturedMinor">): bigint =>
  order.financialStatus === "pending" && order.status !== "cancelled" ? subtractMinor(order.totalMinor, order.capturedMinor) : 0n;

/** The pay link of the draft order that made this order, when it has one. */
export async function paymentLinkOf(tx: Pick<Tx, "select">, orgId: string, orderId: string): Promise<string | null> {
  const [draft] = await tx.select({ url: draftOrders.paymentUrl }).from(draftOrders)
    .where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.completedOrderId, orderId)));
  return draft?.url ?? null;
}

