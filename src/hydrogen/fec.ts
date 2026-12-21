// POST /.well-known/shopify/fec/produce: Hydrogen 2026.10's analytics path. On a Shopify Online Store the myshopify.com edge forwards this first-party
// path to Shopify's Frontend Event Collector; a headless storefront has no such edge, so Hydrogen proxies the same path to the shop's origin
// (@shopify/hydrogen core/request-routing/interceptors/well-known: the allowlist is this path and the Apple Pay file). Archway answers it by turning
// what arrives into the batch POST /api/collect takes and running that batch through the same code: consent, validation, personal-data drop, idempotent event_id.
//
// WHAT IS NOT VERIFIED. The sender of this path is not in the @shopify/hydrogen package: the browser script that posts to it is loaded from Shopify's
// CDN at run time, so its payload could not be read here. What the mapper accepts comes from what the package does document: its analytics reference
// says the bus sends `page_viewed`, `product_viewed`, `collection_viewed`, `search_viewed` and `product_added_to_cart` to Monorail's `produce_batch`
// "using the customer-tracking schema", and Monorail's batch is `{ events: [{ schema_id, payload, metadata }], metadata }`. So the mapper reads that
// envelope (or one bare event, or an array of events) and finds each field under the names Shopify's customer-tracking payloads use, with aliases. It
// refuses an event it cannot name and reports why in `rejected`, so the first real capture shows what to add. Capture one request from a real 2026.10
// storefront and fix `FIELD_ALIASES` before trusting the numbers.
import { clientRetryAfter, throttled } from "../http/client-limit.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import type { Db } from "../db/client.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { BatchError, MAX_BODY_BYTES, parseBatch } from "../collect/validate.ts";
import { ingestBatch } from "../collect/routes.ts";
import { readBoundedText } from "../http/body.ts";
import { respondError } from "../http/errors.ts";
import { resolveDeploymentShop } from "../shop/resolve.ts";
import type { HydrogenDeps } from "./routes.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Where a field may be found in a customer-tracking payload, first match wins. */
const FIELD_ALIASES = {
  name: ["event_name", "eventName", "name", "event"],
  id: ["event_id", "eventId", "id"],
  time: ["event_time", "eventTime", "timestamp", "event_created_at_ms", "created_at"],
  client: ["unique_token", "uniqueToken", "clientId", "client_id"],
  session: ["visit_token", "visitToken", "sessionId", "session_id"],
  analytics: ["analytics_allowed", "analyticsAllowed", "analytics_processing_allowed"],
} as const;
const first = (o: Obj, names: readonly string[]): unknown => { for (const n of names) if (o[n] !== undefined && o[n] !== null) return o[n]; return undefined; };

/** Shopify's names for the events the collector knows, from the several spellings the senders have used. */
const NAMES: Record<string, string> = {
  page_viewed: "page_viewed", page_view: "page_viewed", page_rendered: "page_viewed",
  product_viewed: "product_viewed", product_page_rendered: "product_viewed", product_view: "product_viewed",
  collection_viewed: "collection_viewed", collection_page_rendered: "collection_viewed", collection_view: "collection_viewed",
  search_viewed: "search_submitted", search_submitted: "search_submitted", search_view: "search_submitted",
  product_added_to_cart: "product_added_to_cart", add_to_cart: "product_added_to_cart", cart_add: "product_added_to_cart",
  product_removed_from_cart: "product_removed_from_cart", cart_viewed: "cart_viewed",
};

/** What the payload says about consent: true or false, or undefined when it says nothing. */
const consentOf = (...sources: Obj[]): boolean | undefined => {
  for (const s of sources) {
    const v = first(s, FIELD_ALIASES.analytics);
    if (typeof v === "boolean") return v;
    if (v === "true" || v === "false") return v === "true";
    if (isObj(s.consent) && typeof s.consent.analytics === "boolean") return s.consent.analytics;
  }
  return undefined;
};

const toIso = (v: unknown): string | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v < 1e11 ? v * 1000 : v).toISOString();
  if (typeof v === "string" && v && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  if (typeof v === "string" && /^\d{10,13}$/.test(v)) return toIso(Number(v));
  return undefined;
};

/** Rows the payload carries as JSON text (`products`) become objects, so the collector's personal-data drop sees them. */
const unpack = (v: unknown): unknown => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } };

export type FecResult = { token?: string; batch: { consent: { analytics: boolean }; events: Obj[] }; refused: { index: number; reason: string }[] };

/** The batch /api/collect takes, from whatever arrived. Consent is the batch's: every event that says it is not allowed, or none that says it is, makes it false. */
export function fecToBatch(raw: unknown, now: Date): FecResult {
  const envelope = isObj(raw) ? raw : {};
  const list: unknown[] = Array.isArray(raw) ? raw : Array.isArray(envelope.events) ? envelope.events : isObj(raw) ? [raw] : [];
  const refused: FecResult["refused"] = [];
  const events: Obj[] = [];
  const sentAt = toIso(isObj(envelope.metadata) ? envelope.metadata.event_sent_at_ms : undefined);
  let allowed: boolean | undefined;
  list.forEach((item, index) => {
    if (!isObj(item)) { refused.push({ index, reason: "not an object" }); return; }
    const payload = isObj(item.payload) ? item.payload : item;
    const meta = isObj(item.metadata) ? item.metadata : {};
    const rawName = first(payload, FIELD_ALIASES.name) ?? first(item, FIELD_ALIASES.name);
    const name = typeof rawName === "string" ? NAMES[rawName.toLowerCase()] : undefined;
    if (!name) { refused.push({ index, reason: `unknown event name${typeof rawName === "string" ? ` ${JSON.stringify(rawName.slice(0, 60))}` : ""}` }); return; }
    const consent = consentOf(payload, item, envelope);
    if (consent === false) allowed = false; else if (consent === true && allowed !== false) allowed = true;
    const time = toIso(first(payload, FIELD_ALIASES.time)) ?? toIso(meta.event_created_at_ms) ?? sentAt ?? now.toISOString();
    const clientId = first(payload, FIELD_ALIASES.client);
    const sessionId = first(payload, FIELD_ALIASES.session);
    // An event with no id of its own gets one made from what identifies it, so the same event sent twice is stored once.
    const given = first(payload, FIELD_ALIASES.id);
    const eventId = typeof given === "string" && /^[A-Za-z0-9_.:-]{8,128}$/.test(given) ? given
      : `fec_${createHash("sha256").update(JSON.stringify([name, clientId, sessionId, time, payload.url ?? payload.canonical_url ?? payload.path ?? ""])).digest("hex").slice(0, 32)}`;
    const data: Obj = { ...payload };
    for (const k of [...FIELD_ALIASES.name, ...FIELD_ALIASES.id, ...FIELD_ALIASES.time, ...FIELD_ALIASES.client, ...FIELD_ALIASES.session, ...FIELD_ALIASES.analytics]) delete data[k];
    if ("products" in data) data.products = unpack(data.products);
    const context: Obj = {};
    for (const k of ["url", "canonical_url", "path", "referrer", "title", "search", "currency", "shop_id", "storefront_id", "country", "language"]) if (data[k] !== undefined) context[k] = data[k];
    events.push({ event_id: eventId, name, timestamp: time, clientId: typeof clientId === "string" ? clientId : undefined, sessionId: typeof sessionId === "string" ? sessionId : undefined, context, data });
  });
  const token = typeof envelope.token === "string" ? envelope.token : undefined;
  // No event says analytics is allowed: nothing is stored. Consent is never assumed.
  return { token, batch: { consent: { analytics: allowed === true }, events }, refused };
}

export function fecRoutes(db: Db, deps: HydrogenDeps, now: () => Date = () => new Date(), limiter = makeLimiter): Hono {
  const app = new Hono();
  const perClient = limiter({ name: "fec-produce", max: 600, windowMs: 60_000 });
  app.use("*", orgScope());
  app.post("/.well-known/shopify/fec/produce", async (c) => {
    try {
      const text = await readBoundedText(c.req.raw, MAX_BODY_BYTES);
      if (text === null) throw new BatchError(413, "the body is too large");
      let raw: unknown;
      try { raw = JSON.parse(text); } catch { throw new BatchError(400, "the body must be JSON"); } // a beacon sends text/plain
      const { token: inBody, batch, refused } = fecToBatch(raw, now());
      const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token") ?? inBody;
      const orgId = await resolveDeploymentShop(db, { hostname: new URL(c.req.url).hostname, orgId: deps.orgId, token });
      if (!orgId) throw new BatchError(401, token ? "unknown storefront access token" : "no shop to record this for");
      bindOrg(orgId);
      const wait = await clientRetryAfter(c, perClient, orgId);
      if (wait) return throttled(c, wait);
      if (!batch.events.length) return c.json({ accepted: 0, duplicates: 0, rejected: refused }, 202);
      // The collector's own parser: consent is checked there (a batch without analytics consent is a 403), and so are the event shape, its age, its size and the personal-data drop.
      const parsed = parseBatch(batch, now());
      const done = await ingestBatch(db, orgId, parsed, { userAgent: c.req.header("user-agent") });
      return c.json({ ...done, rejected: [...refused, ...done.rejected] }, 202);
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });
  return app;
}
