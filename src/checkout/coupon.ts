// The one Checkout coupon of a checkout (its discounts and gift card amount together). It is made with an id derived from the checkout and
// expires with the session (`redeem_by`), and is deleted when the checkout is released without an order. Deleting is tidiness, not safety: a
// failure is logged and the coupon expires by itself.
import { logger } from "../ops/log.ts";
import { STRIPE_CLIENT_CALL } from "./stripe.ts";
import type { StripePort } from "./stripe.ts";

export const couponIdOf = (checkoutId: string) => `ck-${checkoutId}`;

/** Best effort and bounded: never throws. A checkout that made no coupon has nothing to delete (Stripe's "no such coupon" is not logged). */
export async function dropCoupon(stripe: StripePort | undefined, checkoutId: string | null | undefined, timeoutMs?: number): Promise<void> {
  if (!stripe || !checkoutId) return;
  try {
    // No budget named: the client's own bound. A budget: only that long, and no retry.
    await stripe.deleteCoupon(couponIdOf(checkoutId), timeoutMs === undefined ? STRIPE_CLIENT_CALL : { timeoutMs, retries: 0 });
  } catch (error) {
    if ((error as { code?: string }).code === "resource_missing") return;
    logger.warn("checkout.coupon_not_deleted", { checkoutId, reason: error instanceof Error ? error.message : String(error) });
  }
}
