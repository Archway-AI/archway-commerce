import { createHash } from "node:crypto";
import type { orders } from "../db/schema.ts";

/** Imported and recurring orders can have synthetic checkouts, but neither represents a shopper's cart. */
export function shopperCheckoutId(order: Pick<typeof orders.$inferSelect, "source" | "checkoutId" | "stripeInvoiceId" | "stripeCheckoutSessionId">) {
  if (order.source !== null || (order.stripeInvoiceId !== null && order.stripeCheckoutSessionId === `invoice:${order.stripeInvoiceId}`)) return null;
  return order.checkoutId;
}

/** Stable cart correlation across events and order webhooks, using neither cart credential. */
export const publicCartToken = (orgId: string, cartId: string): string =>
  createHash("sha256").update(`archway:public-cart:v1:${orgId}:${cartId}`).digest("hex").slice(0, 32);
