// HTTP Strict Transport Security on every response of the API, its pages (checkout, thank-you, order status, sign-in) and its errors.
// Two years, the value Vercel's own edge sends. includeSubDomains and preload are left out: they bind every host under a shop's or the API's
// domain, which is the owner's choice to make, not this server's. A browser ignores the header on a plain-http response (RFC 6797 8.1), so
// local http development is unaffected.
import type { MiddlewareHandler } from "hono";

export const STRICT_TRANSPORT_SECURITY = "max-age=63072000";

export const strictTransportSecurity: MiddlewareHandler = async (c, next) => {
  await next();
  c.res.headers.set("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY);
  c.res.headers.set("X-Content-Type-Options", "nosniff");
};
