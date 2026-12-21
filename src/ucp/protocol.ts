// The MCP side of UCP: JSON-RPC 2.0 over one POST endpoint, answered as plain JSON (the Streamable HTTP transport allows it, and a stateless server
// has no stream to open). initialize, ping, tools/list and tools/call; notifications get 202. Tool definitions and handlers are one table, so
// tools/list can never offer what tools/call does not do.
import { cancelCart, createCart, getCart, updateCart } from "./cart.ts";
import type { CartDeps } from "./cart.ts";
import { getProduct, InvalidParams, lookupCatalog, searchCatalog } from "./catalog.ts";
import type { CatalogDeps } from "./catalog.ts";
import { parseAgentOrderId } from "../checkout/agent.ts";
import { cancelCheckout, completeCheckout, createCheckout, getCheckout, getOrder as getAgentOrder, UcpProtocolError, updateCheckout } from "./checkout.ts";
import type { UcpCheckoutDeps } from "./checkout.ts";
import { askBusiness } from "./ask.ts";
import type { Caller } from "./auth.ts";
import { lookupLocations, searchLocations } from "./location.ts";
import { getOrder, readableOrder } from "./order.ts";
import { AuthRequired, CAP, COMMON, errorResult, SHOPPING } from "./envelope.ts";

type Json = Record<string, any>;
/** `caller` is who made this request: the platform whose signature verified (or none) and the buyer's bearer token (if sent). It is set by the route, never by the body. */
export type UcpDeps = CatalogDeps & CartDeps & UcpCheckoutDeps & { caller?: Caller; customer?: { secret?: string; now?: () => Date } };

/**
 * `get_order` takes two kinds of id: an agent checkout's order id `ord_<uuid>_<key>` (src/ucp/checkout.ts) and `gid://shopify/Order/{id}` (lane
 * SMCP, src/ucp/order.ts). Who may read is one rule for both, SMCP's (readableOrder, docs/ucp.md "Two order ids"): the platform whose cart the order grew
 * out of (signed), the buyer's scoped token, or the order's own status link. The ord_ id is then shown in FD2's shape, the gid in SMCP's.
 */
const readOrder = async (deps: UcpDeps, args: Json) => {
  if (!(typeof args.id === "string" && parseAgentOrderId(args.id.trim()))) return getOrder(deps, args);
  const read = await readableOrder(deps, args);
  return "answer" in read ? read.answer : getAgentOrder(deps, args, { statusLink: read.via === "status_link" });
};

const META = { type: "object", additionalProperties: true, description: "UCP request metadata. meta['ucp-agent'].profile is the URL of the calling platform's UCP profile.", properties: { "ucp-agent": { type: "object", properties: { profile: { type: "string", format: "uri" } }, required: ["profile"] }, "idempotency-key": { type: "string", description: "A UUID for retry safety. Required on cancel_cart, complete_checkout and cancel_checkout." } }, required: ["ucp-agent"] };
const META_IDEMPOTENT = { ...META, required: ["ucp-agent", "idempotency-key"] };
const obj = (properties: Json, required: string[], idempotent = false) => ({ type: "object", properties: { meta: idempotent ? META_IDEMPOTENT : META, ...properties }, required: ["meta", ...required] });
const LINE_ITEMS = { type: "array", maxItems: 250, items: { type: "object", properties: { id: { type: "string", description: "An existing line's id, to keep it" }, item: { type: "object", properties: { id: { type: "string", description: "A product variant id, gid://shopify/ProductVariant/…" } }, required: ["id"] }, quantity: { type: "integer", minimum: 1 } }, required: ["item", "quantity"] } };
const CART = { type: "object", description: "The whole cart. It must not contain id.", properties: { line_items: LINE_ITEMS, context: { type: "object", properties: { address_country: { type: "string" }, language: { type: "string" }, currency: { type: "string" }, intent: { type: "string" } } }, buyer: { type: "object", properties: { email: { type: "string" } } }, discounts: { type: "object", properties: { codes: { type: "array", items: { type: "string" } } } } }, required: ["line_items"] };
const CONTEXT = { type: "object", properties: { address_country: { type: "string" }, address_region: { type: "string" }, postal_code: { type: "string" }, language: { type: "string" }, currency: { type: "string" }, intent: { type: "string" } } };
const POSTAL_ADDRESS = { type: "object", additionalProperties: true, properties: { id: { type: "string" }, type: { type: "string" }, first_name: { type: "string" }, last_name: { type: "string" }, full_name: { type: "string" }, street_address: { type: "string" }, extended_address: { type: "string" }, address_locality: { type: "string" }, address_region: { type: "string" }, postal_code: { type: "string" }, address_country: { type: "string" }, phone_number: { type: "string" } } };
const BUYER = { type: "object", additionalProperties: true, properties: { first_name: { type: "string" }, last_name: { type: "string" }, email: { type: "string" }, phone_number: { type: "string" }, consent: { type: "object", additionalProperties: true } } };
const FULFILLMENT = {
  type: "object", additionalProperties: true,
  properties: {
    methods: {
      type: "array",
      items: {
        type: "object", additionalProperties: true,
        properties: {
          id: { type: "string" }, type: { type: "string" }, line_item_ids: { type: "array", items: { type: "string" } },
          selected_destination_id: { type: ["string", "null"] },
          destinations: { type: "array", items: POSTAL_ADDRESS },
          groups: { type: "array", items: { type: "object", additionalProperties: true, properties: { id: { type: "string" }, selected_option_id: { type: ["string", "null"] } } } },
        },
      },
    },
  },
};
const DISCOUNTS = { type: "object", properties: { codes: { type: "array", items: { type: "string" } } } };
const PAYMENT = {
  type: "object", additionalProperties: true,
  properties: {
    instruments: {
      type: "array",
      items: {
        type: "object", additionalProperties: true,
        properties: {
          id: { type: "string" }, handler_id: { type: "string" }, type: { type: "string" }, selected: { type: "boolean" },
          billing_address: POSTAL_ADDRESS, display: { type: "object", additionalProperties: true },
          credential: { type: "object", additionalProperties: true, properties: { type: { type: "string" }, token: { type: "string" } } },
        },
      },
    },
  },
};
const CHECKOUT_CREATE = {
  type: "object", additionalProperties: true,
  description: "Checkout fields. Supply cart_id (from create_cart) or non-empty line_items. Must not contain id.",
  properties: { cart_id: { type: "string" }, line_items: LINE_ITEMS, buyer: BUYER, context: CONTEXT, fulfillment: FULFILLMENT, discounts: DISCOUNTS, currency: { type: "string" }, payment: PAYMENT, signals: { type: "object", additionalProperties: true }, attribution: { type: "object", additionalProperties: true } },
};
const CHECKOUT_UPDATE = { ...CHECKOUT_CREATE, description: "Full replacement of checkout fields. Must not contain id.", required: ["line_items"] };
const CHECKOUT_COMPLETE = {
  type: "object", additionalProperties: true,
  description: "Payment instruments (or empty payment object to receive a continue_url handoff) and optional buyer consent/signals.",
  properties: { payment: PAYMENT, buyer: { type: "object", additionalProperties: true, properties: { consent: { type: "object", additionalProperties: true } } }, signals: { type: "object", additionalProperties: true }, attribution: { type: "object", additionalProperties: true } },
};

/** `cap` is the capability this tool belongs to and `service` the UCP service it is served under: the business profile is built from these two fields, so it cannot advertise what tools/list does not offer. */
type Tool = { name: string; cap: string; service: string; description: string; inputSchema: Json; annotations: Json; run(d: UcpDeps, args: Json): Promise<Json> };
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOLS: Tool[] = [
  { name: "search_catalog", cap: CAP.search, service: SHOPPING, description: "Searches the store's product catalog. Filters: categories, price (minor units), available, product_type, vendor, tag. Answers carry facets with counts and availability as available / limited / out of stock, never a stock number.",
    inputSchema: obj({ catalog: { type: "object", properties: { query: { type: "string" }, context: CONTEXT, filters: { type: "object", properties: { categories: { type: "array", items: { type: "string" } }, price: { type: "object", properties: { min: { type: "integer" }, max: { type: "integer" } } }, available: { type: "boolean" }, product_type: { type: "string" }, vendor: { type: "string" }, tag: { type: "string" } } }, pagination: { type: "object", properties: { cursor: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 250 } } } } } }, ["catalog"]),
    annotations: read, run: searchCatalog },
  { name: "lookup_catalog", cap: CAP.lookup, service: SHOPPING, description: "Batch lookup of products or variants by identifier (up to 10). Unknown identifiers come back as info messages.",
    inputSchema: obj({ catalog: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 }, context: CONTEXT }, required: ["ids"] } }, ["catalog"]),
    annotations: read, run: lookupCatalog },
  { name: "get_product", cap: CAP.lookup, service: SHOPPING, description: "Full product details with variant selection. Each option value says whether it is available and whether a variant exists for it alongside the current selection.",
    inputSchema: obj({ catalog: { type: "object", properties: { id: { type: "string" }, selected: { type: "array", items: { type: "object", properties: { name: { type: "string" }, label: { type: "string" } }, required: ["name", "label"] } }, context: CONTEXT }, required: ["id"] } }, ["catalog"]),
    annotations: read, run: getProduct },
  { name: "create_cart", cap: CAP.cart, service: SHOPPING, description: "Creates a cart from variant ids and quantities. The answer has the cart's id, totals and a continue_url to the store's checkout.",
    inputSchema: obj({ cart: CART }, ["cart"]), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, run: createCart },
  { name: "get_cart", cap: CAP.cart, service: SHOPPING, description: "Reads a cart by id.", inputSchema: obj({ id: { type: "string" } }, ["id"]), annotations: read, run: getCart },
  { name: "update_cart", cap: CAP.cart, service: SHOPPING, description: "Replaces the whole cart: send every line you want to keep. Lines you leave out are removed, and so are discount codes you leave out.",
    inputSchema: obj({ id: { type: "string" }, cart: CART }, ["id", "cart"]), annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, run: updateCart },
  { name: "cancel_cart", cap: CAP.cart, service: SHOPPING, description: "Cancels a cart. It is not found afterwards, so a retry after it succeeded answers not_found. Requires meta['idempotency-key'].",
    inputSchema: obj({ id: { type: "string" } }, ["id"], true), annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, run: cancelCart },
  { name: "create_checkout", cap: CAP.checkout, service: SHOPPING, description: "Creates a checkout session from cart_id or line_items. Returns totals, fulfillment options, payment handlers and continue_url.",
    inputSchema: obj({ checkout: CHECKOUT_CREATE }, ["checkout"]), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, run: createCheckout },
  { name: "get_checkout", cap: CAP.checkout, service: SHOPPING, description: "Reads a checkout session by id, including completion status and order confirmation.",
    inputSchema: obj({ id: { type: "string" } }, ["id"]), annotations: read, run: getCheckout },
  { name: "update_checkout", cap: CAP.checkout, service: SHOPPING, description: "Replaces checkout fields (line items, buyer, fulfillment destination/option, discount codes) and recalculates totals.",
    inputSchema: obj({ id: { type: "string" }, checkout: CHECKOUT_UPDATE }, ["id", "checkout"]), annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, run: updateCheckout },
  { name: "complete_checkout", cap: CAP.checkout, service: SHOPPING, description: "Completes a checkout with a payment instrument, or returns requires_escalation with continue_url when buyer handoff is needed. Requires meta['idempotency-key'].",
    inputSchema: obj({ id: { type: "string" }, checkout: CHECKOUT_COMPLETE }, ["id", "checkout"], true), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, run: completeCheckout },
  { name: "cancel_checkout", cap: CAP.checkout, service: SHOPPING, description: "Cancels an open checkout session. Requires meta['idempotency-key'].",
    inputSchema: obj({ id: { type: "string" } }, ["id"], true), annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, run: cancelCheckout },
  { name: "ask_business", cap: CAP.ask, service: COMMON, description: "Answers a question about the store's policies (returns, shipping, privacy, terms, contact) with the policy's own text and a link to it. It only answers: it never changes a cart or an order.",
    inputSchema: obj({ ask: { type: "object", properties: { query: { type: "string", maxLength: 10000, description: "A natural-language question." }, ids: { type: "array", items: { type: "string" }, description: "Product, variant, collection or cart ids (gid://shopify/…) the question is about. At most 10 are used." }, context: { type: "object", additionalProperties: true, properties: { address_country: { type: "string" }, address_region: { type: "string" }, postal_code: { type: "string" }, language: { type: "string" }, currency: { type: "string" }, intent: { type: "string" } } }, conversation: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }, required: ["query"] } }, ["ask"]),
    annotations: read, run: askBusiness },
  { name: "search_locations", cap: CAP.locationSearch, service: COMMON, description: "Searches the store's public pickup locations by text, distance from a point you give (location.distance), and filters: hours (open_at), amenities and items (in stock there now). An empty request browses. serves is not supported.",
    inputSchema: obj({ location: { type: "object", properties: { query: { type: "string", maxLength: 1000 }, distance: { type: "object", required: ["center", "max"], properties: { center: { type: "object", required: ["latitude", "longitude"], properties: { latitude: { type: "number", minimum: -90, maximum: 90 }, longitude: { type: "number", minimum: -180, maximum: 180 } } }, max: { type: "number", minimum: 0, description: "Inclusive radius in meters." } } }, serves: { type: "object", description: "Not supported by this shop: the request is refused." }, filters: { type: "object", properties: { hours: { type: "object", required: ["open_at"], properties: { open_at: { type: "string", format: "date-time", description: "RFC 3339 instant with Z or a numeric offset." } } }, amenities: { type: "array", minItems: 1, items: { type: "string" }, description: "Reverse-domain amenity ids, such as dev.ucp.amenity.shopping.in_store_pickup. A location matches only when it lists every one." }, items: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string" }, description: "Variant ids. A location matches only when every one can be had there now." } } }, context: { type: "object", additionalProperties: true }, signals: { type: "object", additionalProperties: true }, pagination: { type: "object", properties: { cursor: { type: "string" }, limit: { type: "integer", minimum: 1 } } } } } }, ["location"]),
    annotations: read, run: searchLocations },
  { name: "lookup_locations", cap: CAP.locationLookup, service: COMMON, description: "Looks up public pickup locations by id (up to 25 distinct ids), optionally refined by the same distance and filters as search_locations. Each answer lists the ids that named it in inputs.",
    inputSchema: obj({ location: { type: "object", required: ["ids"], properties: { ids: { type: "array", minItems: 1, items: { type: "string" } }, distance: { type: "object", required: ["center", "max"], properties: { center: { type: "object", required: ["latitude", "longitude"], properties: { latitude: { type: "number", minimum: -90, maximum: 90 }, longitude: { type: "number", minimum: -180, maximum: 180 } } }, max: { type: "number", minimum: 0, description: "Inclusive radius in meters." } } }, serves: { type: "object", description: "Not supported by this shop: the request is refused." }, filters: { type: "object", properties: { hours: { type: "object", required: ["open_at"], properties: { open_at: { type: "string", format: "date-time", description: "RFC 3339 instant with Z or a numeric offset." } } }, amenities: { type: "array", minItems: 1, items: { type: "string" }, description: "Reverse-domain amenity ids, such as dev.ucp.amenity.shopping.in_store_pickup. A location matches only when it lists every one." }, items: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string" }, description: "Variant ids. A location matches only when every one can be had there now." } } }, context: { type: "object", additionalProperties: true }, signals: { type: "object", additionalProperties: true } } } }, ["location"]),
    annotations: read, run: lookupLocations },
  { name: "get_order", cap: CAP.order, service: SHOPPING, description: "Returns the current state of an order: line items, totals, fulfilment events and adjustments. Only the platform that placed the order (a signed request, from a cart it made with create_cart or a checkout it made with create_checkout), the buyer (access token with scope dev.ucp.shopping.order:read), or a buyer holding the order's status link can read it. The same rule holds for an agent checkout's own order id (ord_…, from complete_checkout). Prefer order webhooks over polling.",
    inputSchema: obj({ id: { type: "string", description: "The order's id: gid://shopify/Order/{id}, or an agent checkout's order id ord_…" }, status_link: { type: "string", description: "The order's status page link (the permalink_url complete_checkout gave), for a buyer reading their own order without signing in." } }, ["id"]),
    annotations: read, run: readOrder },
];
const byName = new Map(TOOLS.map((t) => [t.name, t]));
const REQUIRES_IDEMPOTENCY = new Set(["cancel_cart", "complete_checkout", "cancel_checkout"]);

const rpcError = (id: unknown, code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** The profile URL the agent names. It is recorded and checked for shape, never fetched: a profile URL is the caller's, and this server makes no outbound request on its behalf. */
export function profileOf(args: Json): string | null {
  const p = args.meta?.["ucp-agent"]?.profile;
  if (typeof p !== "string") return null;
  try { return new URL(p).protocol === "https:" ? p : null; } catch { return null; }
}

export type Answer = { status: number; body: unknown; headers?: Record<string, string> };

export async function handle(deps: UcpDeps, message: Json, log?: (tool: string, profile: string) => void): Promise<Answer> {
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") return { status: 400, body: rpcError(message?.id, -32600, "Invalid Request") };
  const id = message.id;
  if (id === undefined) return { status: 202, body: null }; // a notification
  const ok = (result: unknown) => ({ status: 200, body: { jsonrpc: "2.0", id, result } });
  switch (message.method) {
    case "initialize": {
      const asked = message.params?.protocolVersion;
      return ok({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: "archway-commerce-ucp", version: "2026-08-25" } });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
    case "tools/call": {
      const name = message.params?.name;
      const args: Json = message.params?.arguments ?? {};
      const tool = typeof name === "string" ? byName.get(name) : undefined;
      if (!tool) return { status: 200, body: rpcError(id, -32602, `unknown tool ${String(name)}`) };
      const profile = profileOf(args);
      if (!profile) return { status: 200, body: rpcError(id, -32001, "meta['ucp-agent'].profile is required and must be an https URL") };
      if (REQUIRES_IDEMPOTENCY.has(tool.name) && (typeof args.meta?.["idempotency-key"] !== "string" || !args.meta["idempotency-key"].trim())) {
        return { status: 200, body: rpcError(id, -32602, `${tool.name} requires meta['idempotency-key']`) };
      }
      log?.(tool.name, profile);
      try { return ok(result(await tool.run(deps, args))); } catch (e) {
        if (e instanceof InvalidParams) return { status: 200, body: rpcError(id, -32602, e.message) };
        if (e instanceof UcpProtocolError) return { status: e.httpStatus, body: rpcError(id, e.code, e.message, e.data) };
        if (e instanceof AuthRequired) return { status: e.status, body: rpcError(id, -32000, e.message, { code: e.code, content: e.message }), headers: { "www-authenticate": e.challenge } };
        throw e;
      }
    }
    default: return { status: 200, body: rpcError(id, -32601, `method not found: ${message.method}`) };
  }
}

/** UCP's MCP binding: the payload in structuredContent, and the same JSON as text for clients that read only content. */
const result = (payload: Json) => ({ structuredContent: payload, content: [{ type: "text", text: JSON.stringify(payload) }] });
