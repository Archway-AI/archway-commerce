// Order MCP (dev.ucp.shopping.order, tool get_order), UCP 2026-08-25: the current state of one order, as UCP's Order object.
//
// WHO MAY READ AN ORDER. An order holds a buyer's name, address and purchases, so the tool is bound twice over and answers an unauthenticated caller with a 401
// challenge, never with data. The rule is the same for both ids an order has here: its gid and an agent checkout's order id (ord_…), which names the
// same order (readableOrder). A buyer holding the order's own status link may read it, as the status page lets them; nobody else without an identity may:
//   * the platform path: a caller whose request signature verified (src/ucp/auth.ts) reads only orders that grew out of a cart THAT platform made through UCP
//     create_cart (cm__ucp_cart_origins, written once with a verified signature). An order from a cart nobody signed, from another platform's cart, from the
//     storefront, or from another shop is not readable by any platform.
//   * the buyer path: a customer's access token with the scope `dev.ucp.shopping.order:read` reads only that customer's orders at this shop.
// Both checks happen in the query itself (the org, then the platform or the customer), and a refusal is the same answer as a missing order, so the tool cannot be
// used to find out which order numbers exist, or whose they are.
//
// The spec's order is built from this shop's own records. What the engine does not hold is left out, not invented: it has no pickup or multi-package
// fulfilment, so `expectations` has one entry (a shipping address) or none; tracking events come from each fulfilment's own shipment status.
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { checkouts, fulfillmentLines, fulfillments, orderEdits, orderLines, orders, refunds, ucpCartOrigins, variants } from "../db/schema.ts";
import { parseAgentOrderId } from "../checkout/agent.ts";
import { orderStatusLinkValid } from "../customer/crypto.ts";
import { verifiedCustomerSession } from "../customer/store.ts";
import { inboundGid, iso } from "../format.ts";
import { displayOrderName } from "../orders/name.ts";
import { AuthRequired, CAP, notFound, ucp } from "./envelope.ts";
import { InvalidParams } from "./catalog.ts";
import type { CatalogDeps } from "./catalog.ts";
import { MAX_SIGNATURE_AGE_SECONDS, isFresh } from "./auth.ts";
import type { Caller } from "./auth.ts";
import type { MailingAddress } from "../orders/address.ts";

type Json = Record<string, any>;
export const ORDER_SCOPE = "dev.ucp.shopping.order:read";
export type OrderDeps = CatalogDeps & { publicUrl: string; caller?: Caller; customer?: { secret?: string; now?: () => Date }; checkout?: { statusLinkSecret?: string } };

const ORDER_ID = /^gid:\/\/shopify\/Order\/(\d{1,18})(?:\?key=[\w-]{1,64})?$/;
const SHIPMENT_EVENTS = new Set(["confirmed", "in_transit", "out_for_delivery", "attempted_delivery", "delivered", "ready_for_pickup"]);

/** What to present, in the form RFC 9728 and RFC 6750 give a client to find the sign-in: the protected-resource document names the authorization server. */
export const orderChallenge = (publicUrl: string, error?: "invalid_token" | "insufficient_scope") =>
  `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource", scope="${ORDER_SCOPE}"${error ? `, error="${error}"` : ""}`;

type Buyer = { customerId: string } | null;

/** The order the caller may read, or null. `null` is also what a missing order, another shop's order and another caller's order all look like. */
async function readable(deps: OrderDeps, legacyId: bigint, buyer: Buyer, platformOk: boolean): Promise<typeof orders.$inferSelect | null> {
  const { db, orgId, caller } = deps;
  if (caller?.platform && platformOk) {
    const [row] = await db.select({ order: orders }).from(orders)
      .innerJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
      .innerJoin(ucpCartOrigins, and(eq(ucpCartOrigins.orgId, checkouts.orgId), eq(ucpCartOrigins.cartId, checkouts.cartId)))
      // A subscription renewal order hangs on a bookkeeping checkout (mode "recurring") that points at the original cart. The platform made that first cart, not
      // the renewals, and a renewal's address can change later, so only the orders of checkouts the platform's cart actually went through are its to read.
      .where(and(eq(orders.orgId, orgId), eq(orders.legacyId, legacyId), eq(ucpCartOrigins.platformId, caller.platform.id), ne(checkouts.mode, "recurring")));
    if (row) return row.order;
  }
  if (buyer) {
    const [row] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.legacyId, legacyId), eq(orders.customerId, buyer.customerId)));
    if (row) return row;
  }
  return null;
}

/** The order an id names: a gid's numeric id, or an agent checkout's order id (`ord_<uuid>_<key>`); null when the ord_ id names no order here. */
async function legacyIdOf(deps: OrderDeps, id: string): Promise<bigint | null | "invalid"> {
  const gid = ORDER_ID.exec(inboundGid(id));
  if (gid) return BigInt(gid[1]);
  const agent = parseAgentOrderId(id);
  if (!agent) return "invalid";
  const [row] = await deps.db.select({ legacyId: orders.legacyId }).from(orders).where(and(eq(orders.orgId, deps.orgId), eq(orders.id, agent.orderId)));
  return row?.legacyId ?? null;
}

/** Whether `link` is this order's own status link (step 1's status page, src/customer/status.ts): signed for this order, its current epoch, and in its window. */
function statusLinkOpens(deps: OrderDeps, link: unknown, order: typeof orders.$inferSelect): boolean {
  const secret = deps.checkout?.statusLinkSecret;
  if (!secret || typeof link !== "string" || link.length > 2048 || !URL.canParse(link)) return false;
  const url = new URL(link);
  const m = /\/orders\/status\/([0-9a-f-]{36})\/(\d{1,18})$/i.exec(url.pathname);
  if (!m || m[1] !== order.orgId || m[2] !== order.legacyId.toString()) return false;
  return orderStatusLinkValid(secret, order, url.searchParams.get("sig") ?? "", url.searchParams.get("exp") ?? "", deps.customer?.now?.() ?? new Date());
}

/**
 * Who may read the order `args.id` names, for both id shapes (one rule, docs/ucp.md "Two order ids"): the order and how it was opened, or the answer to give
 * instead. A caller with no identity gets a 401 challenge (thrown), unless it holds the order's own status link (`status_link`), as the status page allows.
 */
export async function readableOrder(deps: OrderDeps, args: Json): Promise<{ order: typeof orders.$inferSelect; via: "status_link" | "caller" } | { answer: Json }> {
  const { caller } = deps;
  const id = typeof args.id === "string" ? args.id.trim() : args.id;
  if (typeof id !== "string") throw new InvalidParams("id is required: gid://shopify/Order/{id}");
  // A buyer holding the order's status link reads that order and no other. A link that does not open it counts for nothing.
  if (args.status_link !== undefined) {
    const legacyId = await legacyIdOf(deps, id);
    if (typeof legacyId === "bigint") {
      const [order] = await deps.db.select().from(orders).where(and(eq(orders.orgId, deps.orgId), eq(orders.legacyId, legacyId)));
      if (order && statusLinkOpens(deps, args.status_link, order)) return { order, via: "status_link" };
    }
  }
  // Who is asking comes first: a caller with no identity learns nothing, not even whether the id has the right shape.
  if (!caller?.platform && !caller?.bearer) {
    throw new AuthRequired(`get_order needs a signed request from the platform that placed the order, a buyer's access token with the scope ${ORDER_SCOPE}, or the order's status link`, orderChallenge(deps.publicUrl));
  }
  let buyer: Buyer = null;
  if (caller.bearer) {
    const principal = await verifiedCustomerSession(deps.db, deps.orgId, caller.bearer, deps.customer?.now?.() ?? new Date());
    const scoped = !!principal && principal.scope.split(" ").includes(ORDER_SCOPE);
    if (scoped) buyer = { customerId: principal!.customerId };
    // A token that opens nothing is said so, which tells the caller nothing about any order. A platform that signed does not need one.
    else if (!caller.platform) {
      throw principal
        ? new AuthRequired(`The access token does not carry the scope ${ORDER_SCOPE}`, orderChallenge(deps.publicUrl, "insufficient_scope"), "insufficient_scope", 403)
        : new AuthRequired("The access token is not valid for this shop", orderChallenge(deps.publicUrl, "invalid_token"), "invalid_token");
    }
  }
  // Reading an order has no idempotency key to stop a replay, so a platform's signature must say when it was made, and recently: a captured request is useless after minutes.
  const now = Math.floor(Date.now() / 1000);
  const fresh = isFresh(caller.signedAt, now);
  if (caller.platform && !fresh && !buyer) {
    throw new AuthRequired(`get_order needs the signature's created parameter, within ${MAX_SIGNATURE_AGE_SECONDS / 60} minutes of now`, orderChallenge(deps.publicUrl), "signature_stale");
  }
  const legacyId = await legacyIdOf(deps, id);
  if (legacyId === "invalid") throw new InvalidParams("id must be an order id: gid://shopify/Order/{id}, or an agent checkout's order id ord_…");
  const order = legacyId === null ? null : await readable(deps, legacyId, buyer, caller.platform !== null && fresh);
  if (!order) return { answer: notFound(CAP.order, "Order not found") };
  return { order, via: "caller" };
}

/** get_order for a `gid://shopify/Order/{id}`, in UCP's shape. */
export async function getOrder(deps: OrderDeps, args: Json) {
  const read = await readableOrder(deps, args);
  return "answer" in read ? read.answer : present(deps, read.order);
}

// ---- the order, in UCP's shape -----------------------------------------------------------------------------

const money = (minor: bigint) => Number(minor);
const total = (type: string, amount: bigint, display?: string) => ({ type, ...(display ? { display_text: display } : {}), amount: money(amount) });

/** The order's address as UCP's postal address. Names and the address only: no phone, no email. */
function destinationOf(a: MailingAddress | null): Json | null {
  if (!a?.address1) return null;
  const out: Json = {
    first_name: a.firstName ?? undefined, last_name: a.lastName ?? undefined, street_address: a.address1, extended_address: a.address2 ?? undefined,
    address_locality: a.city ?? undefined, address_region: a.provinceCode ?? a.province ?? undefined, address_country: a.countryCode ?? undefined, postal_code: a.zip ?? undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

async function present(deps: OrderDeps, order: typeof orders.$inferSelect): Promise<Json> {
  const { db, orgId } = deps;
  const lines = await db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id))).orderBy(asc(orderLines.productTitle), asc(orderLines.variantTitle), asc(orderLines.id));
  const variantIds = lines.flatMap((l) => (l.variantId ? [l.variantId] : []));
  const legacy = variantIds.length ? await db.select({ id: variants.id, legacyId: variants.legacyId }).from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, variantIds))) : [];
  const legacyOf = new Map(legacy.map((v) => [v.id, v.legacyId]));
  const fulfilments = await db.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.orderId, order.id))).orderBy(asc(fulfillments.createdAt), asc(fulfillments.id));
  const live = new Set(fulfilments.filter((f) => f.status !== "cancelled" && f.status !== "failure").map((f) => f.id));
  const fLines = fulfilments.length ? await db.select().from(fulfillmentLines).where(and(eq(fulfillmentLines.orgId, orgId), eq(fulfillmentLines.orderId, order.id))) : [];
  const doneOf = (lineId: string) => fLines.filter((f) => f.orderLineId === lineId && live.has(f.fulfillmentId)).reduce((n, f) => n + f.quantity, 0);
  const refundRows = await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id), eq(refunds.status, "succeeded"))).orderBy(asc(refunds.createdAt), asc(refunds.id));
  const [{ diff }] = await db.select({ diff: sql<string>`coalesce(sum(${orderEdits.priceDifferenceMinor}), 0)::text` }).from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, order.id)));
  const [checkout] = order.checkoutId ? await db.select({ id: checkouts.id }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, order.checkoutId))) : [];

  const lineGid = (id: string) => `gid://shopify/LineItem/${id}`;
  const line_items = lines.map((l) => {
    const now = l.editedQuantity ?? l.quantity;
    const fulfilled = Math.min(doneOf(l.id), now);
    const keep = (n: bigint) => (l.quantity === 0 ? 0n : (n * BigInt(now)) / BigInt(l.quantity));
    const before = l.unitPriceMinor * BigInt(now);
    const discount = keep(l.discountMinor);
    const variant = l.variantId ? legacyOf.get(l.variantId) : undefined;
    return {
      id: lineGid(l.id),
      item: { id: variant ? `gid://shopify/ProductVariant/${variant}` : lineGid(l.id), title: [l.productTitle, l.variantTitle && l.variantTitle !== "Default Title" ? l.variantTitle : null].filter(Boolean).join(" - "), price: money(l.unitPriceMinor) },
      quantity: { original: l.quantity, total: now, fulfilled },
      totals: [
        total("subtotal", before, "Subtotal"), ...(discount > 0n ? [total("items_discount", -discount, "Discount")] : []),
        total("tax", keep(l.taxMinor), "Tax"), total("total", before - discount + keep(l.taxMinor), "Total"),
      ],
      status: now === 0 ? "removed" : fulfilled >= now ? "fulfilled" : fulfilled > 0 ? "partial" : "processing",
    };
  });

  const destination = destinationOf(order.shippingAddress);
  const shippable = lines.filter((l) => l.requiresShipping && (l.editedQuantity ?? l.quantity) > 0);
  const events = fulfilments.flatMap((f) => {
    if (f.status === "cancelled" || f.status === "failure") return [];
    const lineItems = fLines.filter((x) => x.fulfillmentId === f.id).map((x) => ({ id: lineGid(x.orderLineId), quantity: x.quantity })).filter((x) => x.quantity > 0);
    const base = { ...(f.trackingNumber ? { tracking_number: f.trackingNumber } : {}), ...(f.trackingUrl ? { tracking_url: f.trackingUrl } : {}), ...(f.trackingCompany ? { carrier: f.trackingCompany } : {}), line_items: lineItems };
    const out: Json[] = [{ id: `gid://shopify/Fulfillment/${f.legacyId ?? f.id}?status=created`, occurred_at: iso(f.createdAt), type: "shipped", ...base }];
    if (f.shipmentStatus && SHIPMENT_EVENTS.has(f.shipmentStatus)) out.push({ id: `gid://shopify/Fulfillment/${f.legacyId ?? f.id}?status=${f.shipmentStatus}`, occurred_at: iso(f.updatedAt), type: f.shipmentStatus, ...base });
    return out;
  }).sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));

  const adjustments: Json[] = refundRows.map((r) => ({
    id: `gid://shopify/Refund/${r.id}`, type: "refund", occurred_at: iso(r.createdAt), status: "completed", totals: [total("total", -(r.amountMinor))],
    ...(r.reason ? { description: r.reason } : {}),
  }));
  if (order.status === "cancelled") {
    adjustments.push({ id: `gid://shopify/OrderCancellation/${order.legacyId}`, type: "cancellation", occurred_at: iso(order.cancelledAt ?? order.updatedAt), status: "completed", ...(order.cancelReason ? { description: order.cancelReason } : {}) });
  }
  adjustments.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));

  // Never a signed status link: it shows the buyer's name and address for 90 days and survives revoking the platform or the buyer's token. Both callers of this
  // tool are third parties to the buyer, so they get the storefront.
  const permalink = `${deps.storefrontUrl.replace(/\/$/, "")}/`;
  return {
    ucp: ucp(CAP.order),
    id: `gid://shopify/Order/${order.legacyId}`,
    label: displayOrderName(order),
    checkout_id: checkout ? `gid://shopify/Checkout/${checkout.id}` : `gid://shopify/Order/${order.legacyId}`,
    permalink_url: permalink,
    currency: order.currency,
    totals: [
      total("subtotal", order.subtotalMinor, "Subtotal"), ...(order.discountMinor > 0n ? [total("items_discount", -order.discountMinor, "Discount")] : []),
      total("fulfillment", order.shippingMinor, "Shipping"), total("tax", order.taxMinor, "Tax"), total("fee", 0n, "Fee"), total("total", order.totalMinor + BigInt(diff), "Total"),
    ],
    line_items,
    fulfillment: {
      expectations: destination && shippable.length ? [{
        id: `gid://shopify/Expectation/${order.legacyId}`, method_type: "shipping", destination,
        line_items: shippable.map((l) => ({ id: lineGid(l.id), quantity: l.editedQuantity ?? l.quantity })),
      }] : [],
      events,
    },
    adjustments,
  };
}

