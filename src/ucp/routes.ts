// The shopper-side UCP doors, public and per shop:
//   POST /api/ucp/mcp          Catalog and Cart MCP (protocol.ts)
//   GET  /.well-known/ucp      the business profile agents negotiate from
// The shop is the one the Storefront API would serve: named by a storefront token header when there is one, else the shop of the verified host.
import { Hono } from "hono";
import type { CheckoutDeps } from "../checkout/config.ts";
import { clientOf } from "../customer/http.ts";
import { withReadOnlyOrgTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import type { HydrogenDeps } from "../hydrogen/routes.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { logger } from "../ops/log.ts";
import { resolveDeploymentShop, routedShopOf } from "../shop/resolve.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { probeGuard } from "./cart.ts";
import type { ProbeLimits } from "./cart.ts";
import { authenticate } from "./auth.ts";
import { paymentHandlersFor } from "./envelope.ts";
import { businessProfile } from "./profile.ts";
import { handle, TOOLS } from "./protocol.ts";
import { readBoundedBytes } from "../http/body.ts";

const MAX_BODY = 1_000_000;

/**
 * Calls per window: per caller address, per shop, and per address within one shop (`perShopClient`, default `perClient`: the most of the shop's
 * budget one address can use, so a single caller cannot exhaust it alone). The door is public, so this bounds the load a stranger can put on one
 * shop and how fast one caller can probe it. Counts are shared through Upstash Redis when it is configured, else kept per process.
 * Callers whose address is unknown share one "unknown" slice of each shop's budget.
 */
export type UcpLimits = { perClient: number; perShop: number; perShopClient?: number; windowMs: number; now?: () => number; probe?: ProbeLimits };
export const UCP_LIMITS: UcpLimits = { perClient: 300, perShop: 3000, windowMs: 60_000 };

/** `customer` is the customer-account configuration (its secret signs the order status links and its tokens are the buyer's way to read an order). */
export function ucpRoutes(db: Db, deps: HydrogenDeps, checkout: CheckoutDeps, limits: UcpLimits = UCP_LIMITS, limiter = makeLimiter, customer?: { secret?: string; now?: () => Date }): Hono {
  const app = new Hono();
  app.use("*", orgScope());
  // A limiter counts whatever it is told to; here every call counts.
  const perClient = limiter({ name: "ucp-client", max: limits.perClient, windowMs: limits.windowMs, maxKeys: 10_000, now: limits.now });
  const perShop = limiter({ name: "ucp-shop", max: limits.perShop, windowMs: limits.windowMs, now: limits.now });
  const perShopClient = limiter({ name: "ucp-shop-client", max: limits.perShopClient ?? limits.perClient, windowMs: limits.windowMs, maxKeys: 10_000, now: limits.now });
  const probe = probeGuard(limits.probe, limits.now, limiter);
  const tooMany = (wait: number) => new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "too many requests: wait and try again" } }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": String(wait) } });

  app.get("/.well-known/ucp", (c) => c.json(
    businessProfile(deps.publicUrl, TOOLS, {
      identityLinking: !!customer?.secret,
      paymentHandlers: paymentHandlersFor({ hasStripe: Boolean(checkout.stripe), publishableKey: checkout.stripePublishableKey, livemode: checkout.stripeLivemode }),
    }),
    200,
    { "cache-control": "public, max-age=3600" },
  ));

  app.post("/api/ucp/mcp", async (c) => {
    const client = clientOf(c);
    const clientWait = client ? await perClient.retryAfterSeconds(client) : 0;
    if (clientWait) return tooMany(clientWait);
    if (client) await perClient.fail(client);
    const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token");
    const routed = routedShopOf(c.env);
    const orgId = routed?.answer?.via === "storefrontToken" ? routed.orgId : await resolveDeploymentShop(db, { hostname: new URL(c.req.url).hostname, orgId: deps.orgId, token });
    if (!orgId) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "this server cannot tell which shop you mean" } }, 404);
    bindOrg(orgId);
    // The shop's budget is spent only through each address's own share of it, so one address (or the callers with none) cannot use it all up.
    const share = `${orgId}|${client ?? "unknown"}`;
    const shopWait = Math.max(await perShopClient.retryAfterSeconds(share), await perShop.retryAfterSeconds(orgId));
    if (shopWait) return tooMany(shopWait);
    await perShopClient.fail(share);
    await perShop.fail(orgId);
    const tooLarge = () => c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "request too large" } }, 413);
    if (Number(c.req.header("content-length") ?? 0) > MAX_BODY) return tooLarge();
    // The raw bytes are kept: a body digest is over exactly what was sent, not over the text it decodes to.
    const read = await readBoundedBytes(c.req.raw, MAX_BODY);
    if (read === null) return tooLarge();
    const bytes = new Uint8Array(read);
    let message: unknown;
    try { message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { message = undefined; }
    if (message === undefined) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    if (Array.isArray(message)) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "batches are not supported" } }, 400);
    // The call's reads share read-only transactions of the shop (withReadOnlyOrgTx): reads sent together or straight after one another bind the org
    // once instead of each sending its own begin, bind and commit. Writes and transactions run as they always have, and no read transaction stays
    // open while the call waits on Stripe or an agent's profile.
    return withReadOnlyOrgTx(db, orgId, async () => {
      const who = await authenticate(db, orgId, c, (message ?? {}) as Record<string, any>, bytes);
      if (!who.ok) {
        const f = who.failure;
        return c.json({ jsonrpc: "2.0", id: (message as { id?: unknown })?.id ?? null, error: { code: -32000, message: f.message, data: { code: f.code, content: f.message } } }, f.status as 400);
      }
      const answer = await handle(
        { db, orgId, storefrontUrl: deps.storefrontUrl.replace(/\/$/, ""), ctx: { orgId, db, country: null, language: null }, checkout, publicUrl: deps.publicUrl.replace(/\/$/, ""), checkoutOrigin: deps.checkoutOrigin, probe, caller: who.caller, customer },
        message as Record<string, any>, (tool, profile) => logger.info("ucp.call", { tool, profile, platform: who.caller.platform?.id ?? null }),
      );
      return answer.body === null ? c.body(null, 202) : c.json(answer.body, answer.status as 200, answer.headers);
    });
  });
  app.get("/api/ucp/mcp", (c) => c.json({ error: "POST JSON-RPC to this endpoint" }, 405, { allow: "POST" }));
  return app;
}
