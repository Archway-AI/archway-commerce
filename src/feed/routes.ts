// GET /feeds/:platform/products.csv|json|jsonl — what Merchant Center, Commerce Manager, and ACP agents fetch. The shop is named by its storefront access token, in the
// X-Shopify-Storefront-Access-Token header or the `token` query parameter (a scheduled fetch cannot always set headers). The feed holds only what the
// Storefront API already shows anyone (the same visibility rule, and availability as in stock / limited / out of stock, never a quantity), which is why the storefront token, not an admin credential, opens it.
import { createHash } from "node:crypto";
import { clientRetryAfter, throttled } from "../http/client-limit.ts";
import { matchesIfNoneMatch } from "../http/compression.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { Hono } from "hono";
import { resolveByStorefrontToken } from "../shop/resolve.ts";
import type { Db } from "../db/client.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { acpFeedProducts, feedRows, toAcpJsonl, toCsv, toJson } from "./feed.ts";
import type { Platform } from "./feed.ts";
import { PLATFORMS } from "./feed.ts";

export function feedRoutes(db: Db, url: string | (() => string), limiter = makeLimiter): Hono {
  const app = new Hono();
  const perClient = limiter({ name: "product-feed", max: 30, windowMs: 60_000 });
  app.use("*", orgScope());
  app.get("/feeds/:platform/:file", async (c) => {
    const platform = c.req.param("platform");
    const ext = /^products\.(csv|json|jsonl)$/.exec(c.req.param("file"))?.[1];
    if (!ext) return c.json({ error: "not found" }, 404);
    if (!PLATFORMS.includes(platform as Platform)) return c.json({ error: "the platform is google, meta, tiktok, pinterest or acp" }, 404);
    if (ext === "jsonl" && platform !== "acp") return c.json({ error: "jsonl is only served for the acp feed" }, 404);
    const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token") ?? c.req.query("token");
    const orgId = await resolveByStorefrontToken(db, token);
    if (!orgId) return c.json({ error: "unknown storefront access token" }, 401);
    bindOrg(orgId);
    const wait = await clientRetryAfter(c, perClient, orgId);
    if (wait) return throttled(c, wait);
    const storefrontUrl = typeof url === "function" ? url() : url;
    c.header("Cache-Control", "private, max-age=300");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Vary", "Accept-Encoding");

    let body: string;
    let contentType: string;
    if (platform === "acp" && (ext === "jsonl" || ext === "json")) {
      const feed = await acpFeedProducts(db, orgId, storefrontUrl);
      if (ext === "jsonl") {
        body = toAcpJsonl(feed.products);
        contentType = "application/x-ndjson; charset=utf-8";
      } else {
        body = JSON.stringify(feed);
        contentType = "application/json; charset=utf-8";
      }
    } else {
      const rows = await feedRows(db, orgId, { storefrontUrl, platform: platform as Platform });
      if (ext === "json") {
        body = toJson(rows);
        contentType = "application/json; charset=utf-8";
      } else {
        body = toCsv(rows, platform as Platform);
        contentType = "text/csv; charset=utf-8";
      }
    }

    const etag = `"${createHash("sha256").update(body, "utf8").digest("hex").slice(0, 32)}"`;
    c.header("ETag", etag);
    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304);
    }
    return c.body(body, 200, { "content-type": contentType });
  });
  return app;
}
