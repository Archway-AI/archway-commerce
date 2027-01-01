// A cart that totals zero (a free product, or a code that covers everything) is placed here, with no Stripe session. Stripe's docs do not define a
// payment-mode Checkout Session with a total of 0, and Shopify completes a free order with no payment step. So the order is made the way a paid
// session makes it (ensureOrder: stock committed, discount uses kept, cart completed, `orders/create` and `orders/paid` queued), from a session-shaped
// record of our own. Its id, `free_<checkout id>`, stands in for the Stripe session id the thank-you page and the order are keyed by.
import { and, eq } from "drizzle-orm";
import { shopServerTimingEnabled } from "../ops/server-timing.ts";
import { recordOrderCommit } from "./order-timing.ts";
import { withTx } from "../db/client.ts";
import { lockFailure } from "../customer/holders.ts";
import type { Db, Tx } from "../db/client.ts";
import { checkouts } from "../db/schema.ts";
import { ensureOrder, lockCartOf, lockCheckoutCustomers } from "./orders.ts";
import type { SessionLike } from "./orders.ts";
import { releaseCheckout } from "./release.ts";
import { CheckoutRefused } from "./start.ts";
import type { Created } from "./start.ts";
import { logger } from "../ops/log.ts";
import { preallocateCheckoutOrderCounters, withPreallocatedOrder } from "../db/shop-counters.ts";
import { minorAsNumber } from "../money/money.ts";

export const freeSessionId = (checkoutId: string) => `free_${checkoutId}`;
export const isFreeSession = (sessionId: string) => sessionId.startsWith("free_");

/** What a free order needs that Stripe's page would have collected. Throws CheckoutRefused (before anything is held) when the cart lacks it. */
export function requireFreeOrderDetails(c: { buyerEmail: string | null; shipping: boolean; deliveryAddress?: { address1?: string | null; city?: string | null } | null }): void {
  if (!c.buyerEmail) throw new CheckoutRefused("unavailable", "There is nothing to pay for this order. Add your email to the cart to place it.");
  if (c.shipping && !(c.deliveryAddress?.address1 && c.deliveryAddress.city)) {
    throw new CheckoutRefused("unavailable", "There is nothing to pay for this order. Add your delivery address to the cart to place it.");
  }
}

/** Storefront completion reserves stock and records the attempt in this same transaction. */
export async function placeFreeOrderInTx(tx: Tx, c: Created) {
  const sessionId = freeSessionId(c.checkoutId);
  const address = c.shipping ? c.deliveryAddress ?? null : null;
  const name = address ? [address.firstName, address.lastName].filter(Boolean).join(" ") || null : null;
  const chosen = c.shipping ? c.offer?.options[0] : undefined;
  const session: SessionLike = {
    id: sessionId, payment_status: "no_payment_required", amount_total: 0, currency: c.currency.toLowerCase(), payment_intent: null, client_reference_id: c.checkoutId,
    customer_email: c.buyerEmail, customer_details: { email: c.buyerEmail, name, phone: null, address: null } as never,
    ...(chosen ? {
      shipping_options: [{ shipping_rate: chosen.id }],
      shipping_cost: { amount_subtotal: minorAsNumber(c.shippingMinor), amount_total: minorAsNumber(c.shippingMinor), shipping_rate: chosen.id },
    } : {}),
    metadata: { org_id: c.orgId, checkout_id: c.checkoutId },
  };
  // Lock customers (FOR UPDATE for store credit, FOR KEY SHARE otherwise) then cart before checkouts (src/customer/holders.ts).
  await lockCheckoutCustomers(tx, c.orgId, c.checkoutId, c.buyerEmail);
  await lockCartOf(tx, c.orgId, c.checkoutId);
  // The address goes where a paid session's would: ensureOrder reads a checkout's own delivery address when it priced shipping.
  await tx.update(checkouts).set({ stripeSessionId: sessionId, giftDeliveryAddress: address }).where(and(eq(checkouts.orgId, c.orgId), eq(checkouts.id, c.checkoutId), eq(checkouts.status, "open")));
  const made = await ensureOrder(tx, { orgId: c.orgId, eventId: sessionId, now: new Date() }, session, { livemode: false });
  if (!made) throw new Error("the free checkout did not make an order");
  return made;
}

export async function placeFreeOrder(db: Db, c: Created): Promise<{ kind: "paid"; sessionId: string; free: true; orgId: string; successUrl?: string | null; commitMs?: number }> {
  const sessionId = freeSessionId(c.checkoutId);
  const txStart = shopServerTimingEnabled(c.orgId) ? performance.now() : undefined;
  let made;
  try {
    // Its numbers before the transaction opens (src/db/shop-counters.ts): the order's transaction then holds no counter lock.
    const counters = await preallocateCheckoutOrderCounters(db, c.orgId, c.checkoutId);
    made = await withPreallocatedOrder(counters, () => withTx(db, tx => placeFreeOrderInTx(tx, c)));
  } catch (error) {
    await withTx(db, (tx) => releaseCheckout(tx, c.orgId, c.checkoutId)).catch((e) => logger.error("checkout.free_release_failed", e, { checkoutId: c.checkoutId }));
    // A row this order needs is held by another request (an erasure of the buyer) and the wait ran out, or the two deadlocked: nothing was written. The shopper tries again (as start.ts's mapRefusal does).
    if (lockFailure(error)) throw new CheckoutRefused("in_progress", "This cart is being changed by another request. Please try again.");
    throw error;
  }
  const success = c.successUrl ? { successUrl: c.successUrl } : {};
  if (txStart !== undefined && made.created) {
    const commitMs = await recordOrderCommit(db, c.orgId, made.order.id, performance.now() - txStart);
    return { kind: "paid", sessionId, free: true, orgId: c.orgId, ...success, commitMs };
  }
  return { kind: "paid", sessionId, free: true, orgId: c.orgId, ...success };
}
