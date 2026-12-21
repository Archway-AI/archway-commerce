// Test support for the contract suite: the environment that makes scripts/dev-customer-server.ts serve shop A (the org it places its test orders in)
// as its deployment's shop. UCP's discovery documents (/.well-known/ucp and the sign-in metadata) take no storefront token and resolve only by a
// verified domain or the deployment's default shop, so the UCP conformance run needs it. This configures a local dev server; it looks nothing up.
// (src/shop/routes.test.ts allows the variable's name only in src/shop/resolve.ts and in test-support files.)
export const SHOP_A = "00000000-0000-4000-8000-000000000001";
export const devServerServesShopA = { NODE_ENV: "development", ARCHWAY_SHOP_ORG_ID: SHOP_A } as const;
