import { and, eq, isNull } from "drizzle-orm";
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { clientOf, trustedProxy } from "../customer/http.ts";
import type { Db } from "../db/client.ts";
import { domainShop } from "../db/preorg.ts";
import { shops } from "../db/schema.ts";
import { hasBearer } from "../http/bearer.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { detailsDigest, detailsInput, detailsVersion, readDetails, requireRecipientDigest } from "./details.ts";
import { dnsHostname } from "./executors.ts";
import { registerPreferenceRoutes } from "./preferences.ts";
import { registerPrivacySettingsRoutes } from "./privacy-settings.ts";

export function registerTlsAsk(app: Hono, db: Db, env: NodeJS.ProcessEnv): void {
  const limiter = makeLimiter({ name: "tls-ask", max: 120, windowMs: 60_000 }, env);
  const token = env.ARCHWAY_TLS_ASK_TOKEN;
  const trust = trustedProxy(env);
  app.get("/internal/tls/ask", async c => {
    c.header("cache-control", "no-store");
    if (!token?.trim()) return c.json({ allowed: false }, 503);
    const wait = await limiter.consume(clientOf(c, trust) ?? "unknown");
    if (wait) {
      c.header("retry-after", String(wait));
      return c.json({ allowed: false }, 429);
    }
    if (!hasBearer(c.req.header("authorization"), token) && !hasBearer("Bearer " + (c.req.query("token") ?? ""), token)) {
      return c.json({ allowed: false }, 401);
    }
    const names = c.req.queries("domain");
    const host = names?.length === 1 && dnsHostname(names[0]);
    if (!host) return c.json({ allowed: false }, 404);
    if ((await domainShop(db, host))?.disabledAt === null) return c.json({ allowed: true });
    const [permanent] = await db.select({ domain: shops.myshopifyDomain }).from(shops)
      .where(and(eq(shops.myshopifyDomain, host), isNull(shops.disabledAt))).limit(1);
    return permanent ? c.json({ allowed: true }) : c.json({ allowed: false }, 404);
  });
}

export function registerShopRoutes(app: Hono, kit: AdminKit): void {
  app.get(`${kit.org}/shop/details`, kit.read(readDetails));
  app.patch(`${kit.org}/shop/details`, kit.write("cm.shop.details_update", async (_orgId, body) => {
    const patch = detailsInput(body);
    // What the caller read is a parameter of the request, as it is for every other guarded action; the executor checks each under the shop's row lock:
    // the details version (the store details, shared with PATCH /shop) and the digest of the recipient list (nothing else moves it). A recipient write
    // must carry the digest: the version does not move on one, so it cannot tell two writers apart.
    const { expectedVersion, expectedDigest, ...rest } = body;
    const version = detailsVersion(expectedVersion);
    const digest = detailsDigest(expectedDigest);
    requireRecipientDigest(patch, digest);
    return { body: rest, ...(version === undefined ? {} : { expectedVersion: version }), ...(digest === undefined ? {} : { expectedDigest: digest }) };
  }));
  // Settings > Checkout, Customer accounts, and Customer privacy.
  registerPreferenceRoutes(app, kit);
  registerPrivacySettingsRoutes(app, kit);
}
