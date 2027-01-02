// Customer Accounts MCP server (shopify.dev/docs/apps/build/customer-accounts-mcp): what a signed-in customer's agent may do for them.
//
//   POST /customer/api/mcp                         JSON-RPC 2.0: initialize, ping, tools/list, tools/call
//   GET  /.well-known/customer-account-api         where this shop's MCP and GraphQL endpoints are (the discovery the Shopify page names)
//   GET  /.well-known/openid-configuration         the sign-in server's metadata, at the storefront root
//   GET  /.well-known/oauth-protected-resource[/customer/api/mcp]            RFC 9728
//   GET  /.well-known/oauth-authorization-server/authentication/:shopId     RFC 8414, at the path-inserted address
//
// The credential is a customer access token with the scope `customer-account-mcp-api:full`. It is never part of a client's default scopes (src/customer/clients.ts):
// a merchant registers an agent's client for it on purpose. A token without it, and the `customer-account-api:full` GraphQL scope alone, open nothing here.
// Every tool reads only the signed-in customer's own orders in the shop the token belongs to; the shop comes from the token, never from the request.
// Tool names are this engine's own: Shopify documents the server's behaviour and says to read the tool list, not a fixed set of names.
// Returns can be read but not requested: this engine has no customer-side return request (returns are opened by the merchant, src/returns), so no tool offers one.
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { Db } from "../db/client.ts";
import { fulfillmentLines, fulfillments, orderLines, orders, refunds, returns } from "../db/schema.ts";
import { inboundGid, iso, money } from "../format.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { displayOrderName } from "../orders/name.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { resolveByCustomerSession, resolveDeploymentShop } from "../shop/resolve.ts";
import { API_VERSION } from "../http/api-version.ts";
import { orderGid } from "./account.ts";
import { MCP_SCOPE, UCP_ORDER_SCOPE, shopNumber } from "./clients.ts";
import type { CustomerDeps } from "./config.ts";
import { openidMetadata } from "./oauth.ts";
import { readBoundedText } from "../http/body.ts";
import type { Principal } from "./store.ts";

type Json = Record<string, any>;
type OrderRow = typeof orders.$inferSelect;
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 100_000;
const PAGE = 25;

class BadArguments extends Error {}
const ORDER_ID = /^gid:\/\/shopify\/Order\/(\d{1,18})(?:\?key=[\w-]{1,64})?$/;
const ORDER_NUMBER = /^#?(\d{1,9})$/;

type Tool = { name: string; description: string; inputSchema: Json; run(c: Ctx, args: Json): Promise<Json> };
type Ctx = { db: Db; deps: CustomerDeps; secret: string; principal: Principal };
const ready = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function summary(c: Ctx, o: OrderRow) {
  return {
    id: orderGid(c.secret, o.orgId, o.legacyId), name: displayOrderName(o), number: o.number, placed_at: iso(o.placedAt),
    status: o.status, financial_status: o.financialStatus, fulfillment_status: o.fulfillmentStatus,
    // The signed-in account page (src/customer/account-portal.ts), not a signed status link: that shows the buyer's name and address for 90 days and
    // would outlive the buyer revoking this agent's token.
    total: money(o.totalMinor, o.currency), status_page_url: `${c.deps.storefrontUrl.replace(/\/$/, "")}/account/orders/${o.number}`,
  };
}

/** The customer's own order that `args` names, or null: another customer's order, another shop's and a missing one are all the same answer. */
async function ownOrder(c: Ctx, args: Json): Promise<OrderRow | null> {
  const id = typeof args.order_id === "string" ? ORDER_ID.exec(inboundGid(args.order_id.trim())) : null;
  const number = typeof args.order_number === "string" || typeof args.order_number === "number" ? ORDER_NUMBER.exec(String(args.order_number).trim()) : null;
  if (!id && !number) throw new BadArguments("order_id (gid://shopify/Order/{id}) or order_number (for example #1001) is required");
  const own = and(eq(orders.orgId, c.principal.orgId), eq(orders.customerId, c.principal.customerId));
  const [row] = await c.db.select().from(orders).where(and(own, id ? eq(orders.legacyId, BigInt(id[1])) : eq(orders.number, Number(number![1]))));
  return row ?? null;
}

const TOOLS: Tool[] = [
  { name: "list_orders", description: "Lists the signed-in customer's orders, newest first, with status and total. Pass next_cursor from an answer as cursor for the next page.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: PAGE, description: `How many orders (default 10, at most ${PAGE})` }, cursor: { type: "string", description: "next_cursor from the previous answer" }, status: { type: "string", enum: ["any", "open", "closed", "cancelled"], description: "Default any" } }, additionalProperties: false },
    async run(c, a) {
      const limit = a.limit === undefined ? 10 : a.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > PAGE) throw new BadArguments(`limit must be a whole number from 1 to ${PAGE}`);
      if (a.cursor !== undefined && (typeof a.cursor !== "string" || !/^\d{1,9}$/.test(a.cursor))) throw new BadArguments("cursor must be a next_cursor from an earlier answer");
      if (a.status !== undefined && !["any", "open", "closed", "cancelled"].includes(a.status)) throw new BadArguments("status must be any, open, closed or cancelled");
      const rows = await c.db.select().from(orders).where(and(
        eq(orders.orgId, c.principal.orgId), eq(orders.customerId, c.principal.customerId),
        a.cursor ? lt(orders.number, Number(a.cursor)) : undefined, a.status && a.status !== "any" ? eq(orders.status, a.status) : undefined,
      )).orderBy(desc(orders.number)).limit(limit + 1);
      const page = rows.slice(0, limit);
      return { orders: page.map((o) => summary(c, o)), next_cursor: rows.length > limit ? String(page[page.length - 1].number) : null };
    } },
  { name: "get_order_status", description: "The state of one of the signed-in customer's orders: items, shipments with tracking, refunds and returns. Name it by order_id (gid://shopify/Order/{id}) or order_number (#1001).",
    inputSchema: { type: "object", properties: { order_id: { type: "string", description: "gid://shopify/Order/{id}" }, order_number: { type: "string", description: "The order's number, with or without #" } }, additionalProperties: false },
    async run(c, a) {
      const o = await ownOrder(c, a);
      if (!o) return { error: "not_found", message: `Order not found with ${a.order_id ? "id" : "number"}: ${String(a.order_id ?? a.order_number).slice(0, 64)}` };
      const { orgId } = c.principal;
      const lines = await c.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, o.id)));
      const shipments = await c.db.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.orderId, o.id)));
      const shipped = shipments.length ? await c.db.select().from(fulfillmentLines).where(and(eq(fulfillmentLines.orgId, orgId), eq(fulfillmentLines.orderId, o.id), inArray(fulfillmentLines.fulfillmentId, shipments.map((s) => s.id)))) : [];
      const refunded = await c.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, o.id), eq(refunds.status, "succeeded")));
      const sent = await c.db.select().from(returns).where(and(eq(returns.orgId, orgId), eq(returns.orderId, o.id)));
      const ship = o.shippingAddress;
      return {
        ...summary(c, o),
        items: lines.map((l) => ({ title: l.productTitle, variant: l.variantTitle === "Default Title" ? null : l.variantTitle, quantity: l.editedQuantity ?? l.quantity, unit_price: money(l.unitPriceMinor, o.currency) })),
        totals: { subtotal: money(o.subtotalMinor, o.currency), discount: money(o.discountMinor, o.currency), shipping: money(o.shippingMinor, o.currency), tax: money(o.taxMinor, o.currency), refunded: money(o.refundedMinor, o.currency) },
        ship_to: ship && (ship.address1 || ship.city || ship.countryCode) ? { city: ship.city, region: ship.provinceCode ?? ship.province, country: ship.countryCode } : null,
        shipments: shipments.map((s) => ({
          status: s.status, shipment_status: s.shipmentStatus, carrier: s.trackingCompany, tracking_number: s.trackingNumber, tracking_url: s.trackingUrl,
          items: shipped.filter((x) => x.fulfillmentId === s.id).map((x) => ({ title: lines.find((l) => l.id === x.orderLineId)?.productTitle ?? null, quantity: x.quantity })),
        })),
        refunds: refunded.map((r) => ({ created_at: iso(r.createdAt), amount: money(r.amountMinor, o.currency), reason: r.reason })),
        returns: sent.map((r) => ({ name: `${displayOrderName(o)}-R${r.number}`, status: r.status, requested_at: iso(r.requestedAt) })),
      };
    } },
];
const byName = new Map(TOOLS.map((t) => [t.name, t]));

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

/** What to present, in the RFC 6750 form: the protected-resource document says which authorization server to use and which scope to ask for. */
const challenge = (publicUrl: string, error?: "invalid_token" | "insufficient_scope") =>
  `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource/customer/api/mcp", scope="${MCP_SCOPE}"${error ? `, error="${error}"` : ""}`;

/** The answer for a request the shop dispatcher turned away before any shop was known (no token, or one no shop issued): the same 401 and challenge the route itself gives. */
export function mcpUnauthorized(publicUrl: string, sentToken: boolean): Response {
  return Response.json(rpcError(null, -32001, "Unauthorized: sign in to continue"), { status: 401, headers: { "cache-control": "no-store", "www-authenticate": challenge(publicUrl, sentToken ? "invalid_token" : undefined) } });
}

export function customerMcpRoutes(db: Db, deps: CustomerDeps, opts: { orgId?: string; limiter?: typeof makeLimiter } = {}): Hono {
  const app = new Hono();
  app.use("*", orgScope());
  const perSession = (opts.limiter ?? makeLimiter)({ name: "customer-mcp", max: 120, windowMs: 60_000, maxKeys: 10_000, now: () => deps.now().getTime() });
  const noStore = { "cache-control": "no-store" };

  // ---- discovery ---------------------------------------------------------------------------------------

  /** The shop a discovery document is about: the one the verified host (or the deployment's single shop) names. Without one, there is nothing to say. */
  const shopOf = (c: Context) => resolveDeploymentShop(db, { hostname: new URL(c.req.url).hostname, orgId: opts.orgId });
  const notConfigured = (c: Context) => c.json({ error: "temporarily_unavailable", error_description: deps.problem ?? "customer accounts are not configured" }, 503);
  const documents = async (c: Context, make: (orgId: string) => Json | null) => {
    if (!deps.secret) return notConfigured(c);
    const orgId = await shopOf(c);
    if (!orgId) return c.json({ error: "not_found" }, 404);
    const document = make(orgId);
    return document ? c.json(document, 200, { "cache-control": "public, max-age=300" }) : c.json({ error: "not_found" }, 404);
  };

  app.get("/.well-known/customer-account-api", (c) => documents(c, (orgId) => {
    const issuer = `${deps.publicUrl}/authentication/${shopNumber(orgId)}`;
    return {
      issuer, authorization_endpoint: `${issuer}/oauth/authorize`, token_endpoint: `${issuer}/oauth/token`, jwks_uri: `${issuer}/.well-known/jwks.json`,
      graphql_api: `${deps.publicUrl}/${shopNumber(orgId)}/account/customer/api/${API_VERSION}/graphql`, mcp_api: `${deps.publicUrl}/customer/api/mcp`,
    };
  }));
  app.get("/.well-known/openid-configuration", (c) => documents(c, (orgId) => openidMetadata(deps, shopNumber(orgId))));
  // Only for the shop's own number: the issuer in the document must name this shop.
  app.get("/.well-known/oauth-authorization-server/authentication/:shopId{[0-9]{1,18}}", (c) =>
    documents(c, (orgId) => (c.req.param("shopId") === shopNumber(orgId) ? openidMetadata(deps, c.req.param("shopId")) : null)));
  const protectedResource = (path: string, scopes: string[]) => (c: Context) => documents(c, (orgId) => ({
    resource: `${deps.publicUrl}${path}`, authorization_servers: [`${deps.publicUrl}/authentication/${shopNumber(orgId)}`], scopes_supported: scopes,
    bearer_methods_supported: ["header"], resource_name: "Archway Commerce",
  }));
  app.get("/.well-known/oauth-protected-resource", protectedResource("", [UCP_ORDER_SCOPE]));
  app.get("/.well-known/oauth-protected-resource/customer/api/mcp", protectedResource("/customer/api/mcp", [MCP_SCOPE]));

  // ---- the server --------------------------------------------------------------------------------------

  app.get("/customer/api/mcp", (c) => c.json({ error: "POST JSON-RPC to this endpoint" }, 405, { allow: "POST", ...noStore }));
  app.post("/customer/api/mcp", async (c) => {
    if (!deps.secret) return c.json(rpcError(null, -32000, deps.problem ?? "Customer accounts are not configured"), 503, noStore);
    // Shopify's pages send the token as it is; a Bearer prefix is accepted too.
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const principal = await resolveByCustomerSession(db, token, deps.now());
    if (!principal) return c.json(rpcError(null, -32001, "Unauthorized: sign in to continue"), 401, { ...noStore, "www-authenticate": challenge(deps.publicUrl, token ? "invalid_token" : undefined) });
    bindOrg(principal.orgId);
    if (!principal.scope.split(" ").includes(MCP_SCOPE)) {
      return c.json(rpcError(null, -32001, `Forbidden: this token was not granted ${MCP_SCOPE}`), 403, { ...noStore, "www-authenticate": challenge(deps.publicUrl, "insufficient_scope") });
    }
    const wait = await perSession.retryAfterSeconds(principal.sessionId);
    if (wait) return c.json(rpcError(null, -32000, "too many requests: wait and try again"), 429, { ...noStore, "retry-after": String(wait) });
    await perSession.fail(principal.sessionId);
    if (Number(c.req.header("content-length") ?? 0) > MAX_BODY) return c.json(rpcError(null, -32600, "request too large"), 413, noStore);
    const raw = await readBoundedText(c.req.raw, MAX_BODY);
    if (raw === null) return c.json(rpcError(null, -32600, "request too large"), 413, noStore);
    let message: Json;
    try { message = JSON.parse(raw); } catch { return c.json(rpcError(null, -32700, "Parse error"), 400, noStore); }
    if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return c.json(rpcError((message as Json)?.id, -32600, "Invalid Request"), 400, noStore);
    const id = message.id;
    if (id === undefined) return c.body(null, 202, noStore);
    const ok = (result: unknown) => c.json({ jsonrpc: "2.0", id, result }, 200, noStore);
    switch (message.method) {
      case "initialize": {
        const asked = message.params?.protocolVersion;
        return ok({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: "archway-customer-accounts", version: "1" } });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema, annotations: ready })) });
      case "tools/call": {
        const tool = typeof message.params?.name === "string" ? byName.get(message.params.name) : undefined;
        if (!tool) return c.json(rpcError(id, -32602, `unknown tool ${String(message.params?.name).slice(0, 64)}`), 200, noStore);
        const args = message.params?.arguments ?? {};
        if (typeof args !== "object" || Array.isArray(args)) return c.json(rpcError(id, -32602, "arguments must be an object"), 200, noStore);
        try {
          const payload = await tool.run({ db, deps, secret: deps.secret, principal }, args);
          return ok({ structuredContent: payload, content: [{ type: "text", text: JSON.stringify(payload) }], ...(payload.error ? { isError: true } : {}) });
        } catch (e) {
          if (e instanceof BadArguments) return c.json(rpcError(id, -32602, e.message), 200, noStore);
          throw e;
        }
      }
      default: return c.json(rpcError(id, -32601, `method not found: ${message.method}`), 200, noStore);
    }
  });
  return app;
}
