// POST /checkouts/collect: the checkout and thank-you pages' beacon (assets/analytics.js collectBody). It puts their funnel steps in cm__events, as
// POST /api/collect does the storefront pixel's, so the server-side events port finds the browser's client id for a purchase (serverevents/dispatch.ts).
// The path is under /checkouts/, which the shop's domain already sends to the engine (shop-domain.ts); /api/collect is the storefront's own there.
//
// The page has no storefront token. Its own Stripe session id names the checkout, and so the shop, as the thank-you page's key does (core.ts
// resolveSession). The batch is the collector's: analytics consent required, personal keys dropped, a repeated event_id written once.
// Only the checkout steps are taken, and checkout_completed's purchase_<order> id only for this session's own order, so one session cannot speak
// for another order. Match signals for the ad platforms (click cookies, user agent, address) are kept in context.match of that purchase event
// only, the one event the server reports to a platform (serverevents/dispatch.ts), only with marketing consent and no Global Privacy Control
// (Sec-GPC: 1), and only when the order has a customer. The address and user agent are the request's own, never the page's word. The purchase
// event is linked to its order, so the customer's erasure deletes it with them (customer/privacy.ts); an order without a customer has no erasure.
import { createHash } from "node:crypto";
import { publicCartToken } from "../cart/public-token.ts";
import { decimal } from "../format.ts";
import { readCheckoutBlocks } from "../shop/checkout-blocks.ts";
import { blockMetadata, providerMetadata } from "./block-page.ts";
import { selectCheckoutBlocks } from "./blocks.ts";
import { isIP } from "node:net";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { Db } from "../db/client.ts";
import { boundTo } from "../db/org-scope.ts";
import { domainShop } from "../db/preorg.ts";
import { checkouts, orders } from "../db/schema.ts";
import { readBoundedText } from "../http/body.ts";
import { respondError } from "../http/errors.ts";
import { ingestBatch } from "../collect/routes.ts";
import { BatchError, MAX_CHECKOUT_BEACON_BYTES, parseBatch } from "../collect/validate.ts";
import { clientOf } from "../customer/http.ts";
import { purchaseEventId } from "../../packages/pixel/src/ids.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import type { CheckoutDeps } from "./config.ts";
import { isFreeSession } from "./free.ts";

/** The funnel steps the pages send (assets/analytics.js EVENT_NAMES without checkout_error, which stays on the page). */
const BLOCK_EVENTS = new Set(["checkout_block_viewed", "checkout_block_interacted"]);
export const CHECKOUT_STEPS: ReadonlySet<string> = new Set(["checkout_started", "checkout_contact_info_submitted", "checkout_address_info_submitted", "checkout_shipping_info_submitted", "payment_info_submitted", "checkout_completed", ...BLOCK_EVENTS]);

/** What a match signal must look like to be kept: Meta's _fbp and _fbc (fb.<subdomain index>.<ms>.<id>) and Google's click id. */
const SIGNALS = {
  fbp: /^fb\.\d\.\d{10,13}\.\d{1,30}$/,
  fbc: /^fb\.\d\.\d{10,13}\.[A-Za-z0-9_-]{1,255}$/,
  gclid: /^[A-Za-z0-9_-]{1,255}$/,
} as const;

export type MatchSignals = { fbp?: string; fbc?: string; gclid?: string; userAgent?: string; ipAddress?: string };

/** The signals kept for one request: the page's click cookies that look right, and the request's own user agent and address. */
function matchSignals(c: Context, sent: unknown): MatchSignals {
  const given = sent && typeof sent === "object" ? sent as Record<string, unknown> : {};
  const out: MatchSignals = {};
  for (const [key, pattern] of Object.entries(SIGNALS) as [keyof typeof SIGNALS, RegExp][]) {
    const value = given[key];
    if (typeof value === "string" && pattern.test(value)) out[key] = value;
  }
  const userAgent = c.req.header("user-agent")?.slice(0, 512);
  if (userAgent) out.userAgent = userAgent;
  const ip = clientOf(c);
  if (ip && isIP(ip)) out.ipAddress = ip;
  return out;
}

/**
 * The event's data without what the shopper typed: the checkout's `attributes` and each line's `properties` ({ key, value } pairs, a name for a
 * gift or a note, which redact() cannot recognise). The page does not send them (assets/analytics.js collectBody); a request made by hand that
 * does loses them here. An event of the shopper's browser keeps its data after their erasure (customer/privacy.ts), so it must never hold them.
 */
function withoutTypedText(data: Record<string, unknown>, assignments?: Record<string, string>): Record<string, unknown> {
  const checkout = data.checkout;
  if (!checkout || typeof checkout !== "object" || Array.isArray(checkout)) return data;
  const { attributes: _attributes, block: _block, checkout_experiments: _experiments, ...rest } = checkout as Record<string, unknown>;
  if (assignments && Object.keys(assignments).length) rest.checkout_experiments = assignments;
  const lineItems = Array.isArray(rest.lineItems)
    ? rest.lineItems.map((line) => (line && typeof line === "object" && !Array.isArray(line) ? (({ properties: _properties, ...kept }) => kept)(line as Record<string, unknown>) : line))
    : rest.lineItems;
  return { ...data, checkout: { ...rest, ...(lineItems === undefined ? {} : { lineItems }) } };
}

export function checkoutCollectRoutes(db: Db, deps: Pick<CheckoutDeps, "paymentsShop" | "assumeConsent" | "statusLinkSecret">,
  events?: Pick<EventsConfig, "key">): Hono {
  const app = new Hono();
  app.post("/checkouts/collect", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      const text = await readBoundedText(c.req.raw, MAX_CHECKOUT_BEACON_BYTES);
      if (text === null) throw new BatchError(413, "the body is too large");
      let raw: Record<string, unknown>;
      try { raw = JSON.parse(text); } catch { throw new BatchError(400, "the body must be JSON"); } // a beacon sends text/plain
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BatchError(400, "the body must be a JSON object");
      const found = await checkoutOf(c, raw.sessionId);
      if (!found) return c.json({ error: "not found" }, 404);
      // Global Privacy Control from the browser itself overrides the batch's marketing answer.
      const gpc = c.req.header("sec-gpc")?.trim() === "1";
      const consent = raw.consent && typeof raw.consent === "object" ? { ...raw.consent as Record<string, unknown>, ...(gpc ? { marketing: false } : {}) } : raw.consent;
      const batch = parseBatch({ ...raw, consent }, new Date(), { assumeConsent: deps.assumeConsent, extraEvents: BLOCK_EVENTS });
      // Only an explicit marketing yes keeps match signals (ARCHWAY_DEV_ASSUME_CONSENT does not).
      const match = (consent as { marketing?: unknown } | undefined)?.marketing === true ? matchSignals(c, raw.match) : {};
      return boundTo(found.orgId, async () => {
        const placed = await orderOf(found);
        const own = placed ? purchaseEventId(placed.legacyId) : null;
        // Match signals only for an order with a customer: the customer's erasure is what removes them, and an order without one has no erasure.
        const keep = placed?.hasCustomer ? match : {};
        const hasBlockEvents = batch.events.some((e) => e.event && BLOCK_EVENTS.has(e.event.name));
        const active = hasBlockEvents ? (await readCheckoutBlocks(db, found.orgId)).blocks : [];
        const selected = selectCheckoutBlocks(active, { orgId: found.orgId, assignments: found.assignments });
        const checked = batch.events.map((e) => {
          if (!e.event) return e;
          if (!CHECKOUT_STEPS.has(e.event.name)) return { index: e.index, reason: "not a checkout event" };
          if (e.event.eventId.startsWith("purchase_") && e.event.eventId !== own) return { index: e.index, reason: "not this checkout's order" };
          if (BLOCK_EVENTS.has(e.event.name)) {
            const requested = (e.event.data.checkout as { block?: { blockId?: unknown } } | undefined)?.block?.blockId;
            const placement = selected.find((b) => b.id === requested);
            const provider = active.find(b => "source" in b && b.enabled && b.id === requested);
            const receipt = provider ? providerMetadata(raw.placementReceipt, found.id, deps.statusLinkSecret ?? events?.key) : undefined;
            const meta = placement ? blockMetadata(placement, publicCartToken(found.orgId, found.cartId))
              : receipt && receipt.blockId === requested && receipt.slot === provider?.slot ? receipt : undefined;
            const viewed = e.event.name === "checkout_block_viewed";
            if (!meta || meta.slot === "order_status_after_details" || (meta.slot === "thank_you_after_details" && !placed) ||
                (meta.experimentId && found.assignments[meta.experimentId] !== meta.variantKey) ||
                (!viewed && meta.blockType === "control_holdout")) {
              return { index: e.index, reason: "not a checkout placement" };
            }
            // Reconstruct the metadata and amount from server records. Multiple tabs share one view per checkout placement.
            const currencyCode = found.currency;
            const subtotal = Number(decimal(found.subtotalMinor, currencyCode));
            const block = { ...meta, currencyCode, subtotal };
            const data = { checkout: { currencyCode, subtotalPrice: { currencyCode, amount: subtotal }, block } };
            const eventId = viewed ? createHash("sha256").update(`checkout-block:${found.id}:${meta.slot}:${meta.blockId}`).digest("hex") : e.event.eventId;
            return { ...e, event: { ...e.event, eventId, data } };
          }
          const completion = e.event.name === "checkout_completed" && e.event.eventId === own;
          const event = { ...e.event, data: withoutTypedText(e.event.data, completion ? found.assignments : undefined) };
          return { ...e, event: own !== null && e.event.eventId === own && Object.keys(keep).length ? { ...event, context: { ...event.context, match: keep } } : event };
        });
        return c.json(await ingestBatch(db, found.orgId, { ...batch, events: checked }, { userAgent: c.req.header("user-agent") }), 202);
      });
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });

  /** The checkout the page's Stripe session id names, on this server's payments shop and on the shop whose domain the request came to. */
  async function checkoutOf(c: Context, sessionId: unknown) {
    if (typeof sessionId !== "string" || sessionId.length > 255 || !(sessionId.startsWith("cs_") || isFreeSession(sessionId))) return undefined;
    const rows = await db.select({
      orgId: checkouts.orgId, id: checkouts.id, agentSource: checkouts.agentSource, cartId: checkouts.cartId,
      currency: checkouts.currency, subtotalMinor: checkouts.subtotalMinor, assignments: checkouts.checkoutExperiments,
    }).from(checkouts)
      .where(and(eq(checkouts.stripeSessionId, sessionId), deps.paymentsShop ? eq(checkouts.orgId, deps.paymentsShop) : undefined)).limit(2);
    const found = rows.length === 1 ? rows[0] : undefined;
    if (!found || found.agentSource) return undefined;
    const host = await domainShop(db, new URL(c.req.url).hostname.replace(/\.$/, ""));
    return host && host.orgId !== found.orgId ? undefined : found;
  }

  /** The order made from this checkout (its legacy id, and whether it has a customer), or undefined while there is none. */
  async function orderOf(checkout: { orgId: string; id: string }): Promise<{ legacyId: string; hasCustomer: boolean } | undefined> {
    const [order] = await db.select({ legacyId: orders.legacyId, customerId: orders.customerId }).from(orders).where(and(eq(orders.orgId, checkout.orgId), eq(orders.checkoutId, checkout.id))).limit(1);
    return order ? { legacyId: order.legacyId.toString(), hasCustomer: order.customerId !== null } : undefined;
  }

  return app;
}
