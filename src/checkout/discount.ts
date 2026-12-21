// Applying or removing a discount reloads checkout. The reload replaces the open Stripe session with one priced from the cart.
//
// Only the page that holds the cart's secret key and its open checkout's Stripe session id may change the codes. A code is priced before it is
// written, and one that does not apply is not written, and the answer never says whether a code exists for another customer.
import { checkoutSession } from "./release.ts";
import { createHash } from "node:crypto";
import { and, eq, isNotNull, or } from "drizzle-orm";
import { cartGid, writeCart } from "../cart/cart.ts";
import type { DiscountRejectionReason } from "../cart/pricing.ts";
import type { Db } from "../db/client.ts";
import { carts, checkouts, discountCodes, discountRedeemCodes } from "../db/schema.ts";
import type { CheckoutDeps } from "./config.ts";

/** `hostOrgId`: the shop whose verified domain the request came to, if any; only its carts can be changed there. */
export type DiscountChange = { token: string; key: string; sessionId: string; code: string; remove: boolean; hostOrgId?: string };
export type DiscountOutcome = { kind: "throttled"; seconds: number } | { kind: "changed"; codes: string[] } | { kind: "refused"; message: string } | { kind: "not_found" };

export const MAX_CODE_LENGTH = 255;
const INVALID = "Enter a valid discount code";

/**
 * What the shopper reads for a code that does not apply. A code that is unknown, or that is tied to customers (another one, or a signed-in one),
 * reads as unknown: the page must not tell a stranger that a code exists for somebody else. The rest say what the cart lacks.
 */
const REFUSAL: Record<DiscountRejectionReason, string> = {
  DISCOUNT_NOT_FOUND: INVALID,
  DISCOUNT_ELIGIBLE_CUSTOMER_MISSING: INVALID,
  DISCOUNT_CUSTOMER_NOT_ELIGIBLE: INVALID,
  DISCOUNT_CUSTOMER_USAGE_LIMIT_REACHED: INVALID,
  DISCOUNT_CURRENTLY_INACTIVE: INVALID,
  DISCOUNT_USAGE_LIMIT_REACHED: "This discount code has reached its usage limit.",
  DISCOUNT_PURCHASE_NOT_IN_RANGE: "Your order does not meet the minimum subtotal for this discount code.",
  DISCOUNT_QUANTITY_NOT_IN_RANGE: "Your order does not meet the minimum quantity for this discount code.",
  DISCOUNT_CODE_NOT_HONOURED: "This discount code cannot be combined with your other discounts.",
  DISCOUNT_NO_ENTITLED_LINE_ITEMS: "This discount code does not apply to the items in your order.",
  DISCOUNT_NO_ENTITLED_SHIPPING_LINES: "This discount code does not apply to your order.",
};

/**
 * The pricing engine checks a code's usage limit before its customers (crates/pricing/src/engine.rs judge), so a used-up code for other customers
 * comes back as used up. It must read as unknown too.
 */
async function refusalOf(db: Db, orgId: string, code: string, reason: DiscountRejectionReason): Promise<string> {
  if (reason !== "DISCOUNT_USAGE_LIMIT_REACHED") return REFUSAL[reason] ?? INVALID;
  // The discount behind the code: its first code, or one added to it in bulk (db/0738).
  const upper = code.toUpperCase();
  const [row] = await db.select({ customerIds: discountCodes.customerIds }).from(discountCodes)
    .leftJoin(discountRedeemCodes, and(eq(discountRedeemCodes.orgId, discountCodes.orgId), eq(discountRedeemCodes.discountId, discountCodes.id), eq(discountRedeemCodes.code, upper)))
    .where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.method, "code"), or(eq(discountCodes.code, upper), isNotNull(discountRedeemCodes.id))));
  return row && row.customerIds.length === 0 ? REFUSAL[reason] : INVALID;
}

export async function changeCheckoutDiscount(db: Db, deps: Pick<CheckoutDeps, "paymentsShop">, input: DiscountChange, retryAfter: (orgId: string) => Promise<number>): Promise<DiscountOutcome> {
  const code = input.code.trim();
  if (!code) return { kind: "refused", message: "Enter a discount code" };
  if (code.length > MAX_CODE_LENGTH) return { kind: "refused", message: INVALID };
  // The cart by its secret pair, in this server's payments shop, and its open checkout: the page's own Stripe session must be that checkout's.
  const keySha256 = createHash("sha256").update(input.key).digest("hex");
  const found = await db.select({ orgId: carts.orgId, sessionId: checkoutSession.stripeSessionId }).from(carts)
    .innerJoin(checkouts, and(eq(checkouts.orgId, carts.orgId), eq(checkouts.cartId, carts.id), eq(checkouts.status, "open")))
    .where(and(eq(carts.token, input.token), eq(carts.keySha256, keySha256), deps.paymentsShop ? eq(carts.orgId, deps.paymentsShop) : undefined,
      input.hostOrgId ? eq(carts.orgId, input.hostOrgId) : undefined)).limit(2);
  const cart = found.length === 1 ? found[0] : undefined;
  if (!cart || !cart.sessionId || cart.sessionId !== input.sessionId) return { kind: "not_found" };

  const seconds = await retryAfter(cart.orgId);
  if (seconds) return { kind: "throttled", seconds };
  const ctx = { orgId: cart.orgId, db, country: null, language: null };
  const written = await writeCart(ctx, { kind: "editDiscount", code, remove: input.remove }, cartGid(input));
  if (written.discountRejection) return { kind: "refused", message: await refusalOf(db, cart.orgId, code, written.discountRejection) };
  if (!written.cart) return { kind: "refused", message: written.userErrors[0]?.message ?? "Your discount could not be changed. Please try again." };
  return { kind: "changed", codes: written.cart.cart.discountCodes };
}
