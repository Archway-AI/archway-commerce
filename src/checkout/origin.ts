import { isAllowedBrowserOrigin } from "../http/request-origin.ts";

// Where a shop's checkout lives. Shopify serves checkout on the shop's own domain (/checkouts/cn/<token>), so the link a cart hands out and the
// address Stripe sends a shopper back to are on that domain, not on the API's host. The storefront proxies /checkouts/*, /orders/thanks,
// /orders/status, /checkout-assets/* and the Apple Pay file to this API, so cookies stay first-party. This engine serves those paths in
// src/checkout/routes.ts, src/checkout/pages.ts (ASSET_PATH) and src/hydrogen/routes.ts; the proxy itself is in the storefront (archway-shop).
//
// One function decides the origin, so no builder of a checkout address can disagree with another:
//   urls.checkoutUrl     the shop names its checkout host
//   urls.storefrontUrl   the shop's own site, the usual case
//   urls.publicUrl       this API's address: a shop with no storefront, or local development
const LOCAL = "http://127.0.0.1:4318";

/** The origin of an http(s) address, or undefined when it does not parse as one. Never throws: this runs while a shop's routes are built. */
const originOf = (address: string | undefined): string | undefined => {
  const url = address ? URL.parse(address) : null;
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url.origin : undefined;
};

type CheckoutUrls = { checkoutUrl?: string; storefrontUrl?: string; publicUrl?: string };

function configuredOrigin(urls: CheckoutUrls) {
  return originOf(urls.checkoutUrl) ?? originOf(urls.storefrontUrl) ?? originOf(urls.publicUrl);
}

/**
 * The origin checkout links are built on: the first of the three addresses that parses, as its origin (scheme, host and port). A path, a query or a
 * fragment on an address (the write check refuses them on urls.checkoutUrl, but an older value may hold one) never reaches a link.
 */
export function checkoutOrigin(urls: CheckoutUrls): string {
  return configuredOrigin(urls) ?? LOCAL;
}

/** Verify the browser origin and choose where an offer may send the cart key. Forwarded headers never choose a host. */
export function blockCheckoutOrigin(request: Request, urls: CheckoutUrls): string | undefined {
  const origin = request.headers.get("Origin");
  const configured = configuredOrigin(urls);
  if (!origin || !isAllowedBrowserOrigin(request, [configured])) return;
  if (configured?.startsWith("https:")) return origin.startsWith("https:") ? configured : undefined;
  if (origin.startsWith("https:")) return origin;
  return configured ?? origin;
}

/** The cart's checkout address: Shopify's path, with the cart's secret key. */
export const checkoutLink = (origin: string, token: string, key: string) => `${origin}/checkouts/cn/${token}?key=${key}`;

/** Where Stripe, and a shopper who paid without a page to return to, land: the thank-you page on the checkout host. */
export const thanksLink = (origin: string, sessionId: string) => `${origin}/orders/thanks?session_id=${sessionId}`;
