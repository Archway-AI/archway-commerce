// The browser that completed a cart's checkout keeps a signed cookie for that cart, and only that browser's visit to the cart's checkout link
// opens the order's thank-you page (as Shopify's does). Everyone else who holds the link, such as an agent it was handed to, sees the paid card.
// It is set only on the thank-you page, where the shopper's own browser lands after paying (Stripe's return on hosted checkout, the Elements
// page's own step), never on the checkout link: an agent that fetches the link it was given never gets one.
// One cookie per cart, its name ending in the cart id, so carts never share one; each lasts 30 days, so a browser holds a few at most.
// Path=/: the link is /checkouts/cn/<token> or /checkout/<token>. Its value is seal() of { v, org, cart } with the customer secret
// (ARCHWAY_CUSTOMER_SECRET, CheckoutDeps.statusLinkSecret) under its own label: no personal data, no secret. Without that secret nothing is set
// and no link opens a receipt.
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { seal, unseal } from "../customer/crypto.ts";
import { secure } from "../customer/http.ts";

type Cart = { orgId: string; cartId: string };

const LABEL = "checkout-done/v1";
const TTL_MS = 30 * 86_400_000;
const cookieName = (cart: Cart) => `cm_checkout_done_${cart.cartId}`;

export function markCheckoutDone(c: Context, secret: string | undefined, cart: Cart, now = Date.now()): void {
  if (!secret) return;
  setCookie(c, cookieName(cart), seal(secret, LABEL, { v: 1, org: cart.orgId, cart: cart.cartId }, TTL_MS, now), {
    path: "/", httpOnly: true, sameSite: "Lax", secure: secure(c), maxAge: TTL_MS / 1000,
  });
}

/** Whether this request carries the cart's cookie, signed by this server, unexpired, for the same shop and cart. */
export function checkoutDone(c: Context, secret: string | undefined, cart: Cart): boolean {
  if (!secret) return false;
  const payload = unseal(secret, LABEL, getCookie(c, cookieName(cart)));
  return payload?.v === 1 && payload.org === cart.orgId && payload.cart === cart.cartId;
}
