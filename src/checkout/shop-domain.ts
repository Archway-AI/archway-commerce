// What a shop's own domain must hand to this API so checkout can run there. The storefront (a separate repository: Hydrogen / Next.js) proxies
// these paths to the API and nothing else, so the shopper stays on the shop's domain from cart to thank-you page, cookies stay first-party,
// and the checkout page's own `'self'` Content-Security-Policy keeps meaning "the shop's domain".
//
// This table is the one list. The storefront's rewrite config is generated from it (nextRewrites), docs/checkout-shop-domain.md prints it, and
// shop-domain-proxy.test.ts fails when the engine gains a checkout route that is in neither this table nor ENGINE_HOST_ONLY.

export type ProxiedPath = {
  /** Next.js `rewrites()` source syntax: `:name*` is the rest of the path. */
  source: string;
  /** Why the shop's domain carries it. */
  why: string;
};

export const PROXIED_PATHS: readonly ProxiedPath[] = [
  { source: "/checkouts/:path*", why: "Shopify's checkout path: /checkouts/cn/<token>" },
  { source: "/checkout-assets/:file", why: "the checkout and thank-you pages' script and stylesheet (Content-Security-Policy 'self')" },
  { source: "/orders/thanks", why: "Stripe's return address and the page a free order is sent to" },
  { source: "/orders/status", why: "the thank-you page's loader asks this while the order is made" },
  { source: "/.well-known/apple-developer-merchantid-domain-association", why: "Apple Pay checks this file on the domain that shows the button" },
  { source: "/webhooks/stripe/:path*", why: "a shop that registers its Stripe webhook on its own domain (optional: Stripe may call the API host directly)" },
];

/** Engine routes of the checkout area that a shop's domain does not carry, with the reason. */
export const ENGINE_HOST_ONLY: Readonly<Record<string, string>> = {
  "/checkout/express/config": "the storefront client calls the verified engine domain directly for this shop's express wallets",
  "/checkout/express/quote": "the verified engine domain selects the shop for a wallet quote",
  "/checkout/express/session": "the verified engine domain selects the shop for a wallet session",
  "/checkout/:token": "the address links carried before /checkouts/cn; they were issued on the engine host",
};

/** The `rewrites()` a Next.js storefront returns, pointing at `engineOrigin` (the API, e.g. https://api.commerce.archwayai.com). */
export function nextRewrites(engineOrigin: string): { source: string; destination: string }[] {
  const origin = engineOrigin.replace(/\/+$/, "");
  return PROXIED_PATHS.map(({ source }) => ({ source, destination: `${origin}${source}` }));
}

const toRegExp = (source: string) => new RegExp("^" + source.replace(/\./g, "\\.").replace(/\/:[A-Za-z]+\*$/, "(?:/.*)?").replace(/:[A-Za-z]+/g, "[^/]+") + "$");
const MATCHERS = PROXIED_PATHS.map((p) => ({ ...p, test: toRegExp(p.source) }));

/** Where the storefront sends `pathname` (query string kept by the caller), or null when the path is the storefront's own. */
export function proxyTarget(pathname: string, engineOrigin: string): string | null {
  return MATCHERS.some((m) => m.test.test(pathname)) ? `${engineOrigin.replace(/\/+$/, "")}${pathname}` : null;
}
