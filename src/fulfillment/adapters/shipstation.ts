// ShipStation as a fulfilment provider (src/fulfillment/port.ts), over ShipStation's REST API v1 (ssapi.shipstation.com) with native fetch.
//
// Idempotency: `orderKey` is the fulfilment's id. ShipStation v1's createorder is an upsert on orderKey: for an unknown key it creates the order,
// for a known one it overwrites it with the body sent, orderStatus included, so a repeat would put an on_hold order back to awaiting_shipment
// (shipped and cancelled orders are locked and refuse the update). So the adapter first looks for an order with this key (by order number,
// filtered on orderKey) and returns it unchanged; only an unknown key is sent to createorder, and whatever state createorder answers with is the
// state returned.
//
// Cancel: ShipStation v1's `DELETE /orders/{id}` is a soft delete (`active: false`, orderStatus untouched), not a cancel. The documented cancel is
// createorder with the order's own orderKey and `orderStatus: "cancelled"`, so the adapter reads the order back and re-posts it cancelled.
//
// Errors: 400/401/403/404 on a write/422 are `rejected`, 429/5xx/network/timeout are `unavailable`. A message never carries the key or secret.
//
// SHIP_NOTIFY: ShipStation's webhook carries only a `resource_url` to fetch. That URL is attacker-controlled input until proven otherwise, so
// `validateShipStationResourceUrl` admits exactly https://ssapi.shipstation.com (no credentials, no other host, port or scheme) and the fetch
// refuses redirects. ShipStation v1 does not sign webhook bodies: a native delivery is trusted through a secret token in the callback URL
// (`?token=`, compared in constant time) and, above all, by fetching what it names only from ShipStation's own origin with our credentials.
// A signing relay in front may instead send an HMAC-SHA256 of the raw body in `x-archway-shipping-signature`.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ShipmentStatus } from "../../db/schema.ts";
import { carrierByCompany, resolveTracking } from "../carriers.ts";
import { EMPTY_EVENT } from "../events.ts";
import type { EventInput } from "../events.ts";
import { FulfillmentPortError } from "../port.ts";
import type { FulfillmentPort, Shipment, ShipmentRequest, Tracking } from "../port.ts";
import { MAX_RESPONSE_BYTES, readBoundedResponseText, ResponseTooLarge } from "./tracking.ts";

export const SHIPSTATION_ORIGIN = "https://ssapi.shipstation.com";

export type ShipStationConfig = { apiKey: string; apiSecret: string; baseUrl?: string; timeoutMs?: number; fetch?: typeof fetch };

/** A ShipStation order as read back: the fields the adapter uses, and the rest kept so a cancel can re-post the order whole. */
type ShipStationOrder = { orderId: number | string; orderKey?: string; orderNumber?: string; orderStatus?: string; active?: boolean; [field: string]: unknown };
type ShipStationShipment = {
  shipmentId?: number | string; orderId?: number | string; orderKey?: string; orderNumber?: string; trackingNumber?: string | null; carrierCode?: string | null;
  shipDate?: string | null; createDate?: string | null; voided?: boolean | null;
};

/** ShipStation's carrier codes, as Shopify names the carrier. Codes not here keep the code as the company. */
const CARRIER_CODES: Record<string, string> = {
  usps: "USPS", stamps_com: "USPS", endicia: "USPS", express_1: "USPS", ups: "UPS", ups_walleted: "UPS", fedex: "FedEx", fedex_walleted: "FedEx",
  dhl_express: "DHL Express", dhl_express_worldwide: "DHL Express", dhl_express_us: "DHL Express", dhl_express_uk: "DHL Express", dhl_express_ca: "DHL Express",
  canada_post: "Canada Post", royal_mail: "Royal Mail", australia_post: "Australia Post", dpd: "DPD", dpd_uk: "DPD", postnl: "PostNL", gls: "GLS",
};

export function shipStationTracking(s: ShipStationShipment | null | undefined): Tracking {
  const number = s?.trackingNumber?.trim() || null;
  if (!number) return { company: null, number: null, url: null };
  const code = s?.carrierCode?.trim().toLowerCase() || null;
  const company = code ? CARRIER_CODES[code] ?? carrierByCompany(code)?.company ?? code : undefined;
  const r = resolveTracking({ trackingNumber: number, ...(company !== undefined ? { trackingCompany: company } : {}) });
  return { company: r.trackingCompany, number: r.trackingNumber, url: r.trackingUrl };
}

const NO_TRACKING: Tracking = { company: null, number: null, url: null };

/** A ShipStation order (and, once shipped, its latest live shipment) as Commerce's Shipment. */
export function shipStationShipment(order: ShipStationOrder, shipment: ShipStationShipment | null = null): Shipment {
  const ref = String(order.orderId);
  const status = (order.orderStatus ?? "").toLowerCase();
  if (status === "shipped") return { ref, status: "success", shipmentStatus: "in_transit", tracking: shipStationTracking(shipment) };
  if (order.active === false) return { ref, status: "cancelled", shipmentStatus: null, tracking: NO_TRACKING }; // deleted in ShipStation: it will not ship
  switch (status) {
    case "cancelled": return { ref, status: "cancelled", shipmentStatus: null, tracking: NO_TRACKING };
    case "awaiting_payment": return { ref, status: "pending", shipmentStatus: null, tracking: NO_TRACKING };
    default: return { ref, status: "open", shipmentStatus: null, tracking: NO_TRACKING }; // awaiting_shipment, pending_fulfillment, on_hold
  }
}

const address = (a: NonNullable<ShipmentRequest["shipTo"]>) => ({
  name: a.name ?? ([a.firstName, a.lastName].filter(Boolean).join(" ") || a.company), company: a.company, street1: a.address1, street2: a.address2,
  city: a.city, state: a.provinceCode ?? a.province, postalCode: a.zip, country: a.countryCode, phone: a.phone,
});

/** The ShipStation order for a request. Refuses what ShipStation would refuse, before any call. */
export function shipStationOrderBody(request: ShipmentRequest, orderDate: Date) {
  if (!request.lines.length) throw new FulfillmentPortError("rejected", "a shipment needs at least one line");
  for (const [i, line] of request.lines.entries()) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1) throw new FulfillmentPortError("rejected", `line ${i + 1} needs a whole quantity of at least 1`);
    if (!line.title?.trim()) throw new FulfillmentPortError("rejected", `line ${i + 1} has no title`);
  }
  const to = request.shipTo;
  if (!to) throw new FulfillmentPortError("rejected", "a ShipStation shipment needs an address to ship to");
  if (!to.address1 || !to.city || !to.countryCode) throw new FulfillmentPortError("rejected", "the address to ship to needs address1, city and country");
  const shipTo = address(to);
  if (!shipTo.name) throw new FulfillmentPortError("rejected", "the address to ship to needs a name");
  return {
    orderKey: request.reference,
    orderNumber: String(request.orderNumber),
    orderDate: orderDate.toISOString(),
    orderStatus: "awaiting_shipment",
    billTo: { name: shipTo.name },
    shipTo,
    items: request.lines.map((line, i) => ({
      lineItemKey: `${request.reference}:${i + 1}`, sku: line.sku, quantity: line.quantity,
      name: line.variantTitle && line.variantTitle !== "Default Title" ? `${line.title} - ${line.variantTitle}` : line.title,
    })),
  };
}

type Reply = { status: number; body: unknown; text: string };

type Http = { auth: string; secrets: string[]; timeoutMs: number; fetcher: typeof fetch };

async function call(http: Http, url: string, method: string, body?: unknown): Promise<Reply> {
  const headers: Record<string, string> = { Authorization: http.auth, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const what = `${method} ${new URL(url).pathname}`;
  let res: Response;
  try {
    res = await http.fetcher(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(http.timeoutMs) });
  } catch (error) {
    const e = error as { name?: string; message?: string; cause?: { message?: string } };
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new FulfillmentPortError("unavailable", `ShipStation did not answer ${what} within ${http.timeoutMs} ms`);
    if (/redirect/i.test(`${e?.message ?? ""} ${e?.cause?.message ?? ""}`)) throw new FulfillmentPortError("rejected", `ShipStation answered ${what} with a redirect, which is refused`);
    throw new FulfillmentPortError("unavailable", `ShipStation could not be reached for ${what}`);
  }
  let text = "";
  try {
    text = await readBoundedResponseText(res, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLarge) {
      throw new FulfillmentPortError("unavailable", `ShipStation response for ${what} exceeded ${MAX_RESPONSE_BYTES} bytes`);
    }
    /* an unread body is an empty one */
  }
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  return { status: res.status, body: parsed, text };
}

function failure(http: Http, reply: Reply, what: string): FulfillmentPortError {
  let detail = reply.text;
  for (const s of http.secrets) if (s) detail = detail.split(s).join("[redacted]");
  detail = detail.slice(0, 200);
  if (reply.status === 401 || reply.status === 403) return new FulfillmentPortError("rejected", `ShipStation refused the credentials for ${what} (${reply.status})`);
  if (reply.status === 429 || reply.status >= 500) return new FulfillmentPortError("unavailable", `ShipStation is unavailable for ${what} (${reply.status})`);
  if (reply.status >= 400) return new FulfillmentPortError("rejected", `ShipStation rejected ${what} (${reply.status})${detail ? `: ${detail}` : ""}`);
  return new FulfillmentPortError("unavailable", `ShipStation answered ${what} with an unexpected ${reply.status}`);
}

const basic = (apiKey: string, apiSecret: string) => `Basic ${Buffer.from(`${apiKey}:${apiSecret}`, "utf8").toString("base64")}`;

export class ShipStationFulfillmentProvider implements FulfillmentPort {
  readonly name = "shipstation";
  private readonly baseUrl: string;
  private readonly http: Http;
  /** The clock createorder's orderDate comes from. */
  now: () => Date = () => new Date();

  constructor(config: ShipStationConfig) {
    if (typeof config?.apiKey !== "string" || !config.apiKey.trim() || typeof config.apiSecret !== "string" || !config.apiSecret.trim()) throw new Error("ShipStation needs an API key and secret");
    const apiKey = config.apiKey.trim();
    const apiSecret = config.apiSecret.trim();
    this.baseUrl = (config.baseUrl ?? SHIPSTATION_ORIGIN).replace(/\/+$/, "");
    const auth = basic(apiKey, apiSecret);
    this.http = { auth, secrets: [apiKey, apiSecret, auth.slice(6)], timeoutMs: config.timeoutMs ?? 10_000, fetcher: config.fetch ?? fetch };
  }

  async createShipment(request: ShipmentRequest): Promise<Shipment> {
    const body = shipStationOrderBody(request, this.now());
    const existing = await this.byKey(request.reference, body.orderNumber);
    if (existing) return this.shipmentOf(existing); // as it is: on_hold, shipped or cancelled stay so
    const reply = await this.request("POST", "/orders/createorder", body);
    if (reply.status === 400 || reply.status === 409) {
      // A shipped or cancelled order with this key refuses the upsert: the listing missed it, so look once more before giving up.
      const late = await this.byKey(request.reference, body.orderNumber);
      if (late) return this.shipmentOf(late);
    }
    if (reply.status !== 200 && reply.status !== 201) throw failure(this.http, reply, "POST /orders/createorder");
    return this.shipmentOf(this.order(reply, "POST /orders/createorder")); // the state ShipStation answers with, not the one sent
  }

  async getShipment(ref: string): Promise<Shipment | null> {
    const order = await this.readOrder(ref);
    return order ? this.shipmentOf(order) : null;
  }

  async cancelShipment(ref: string): Promise<Shipment> {
    const order = await this.readOrder(ref);
    if (!order) throw new FulfillmentPortError("not_found", `ShipStation has no order ${ref}`);
    const settled = this.settled(order, ref);
    if (settled) return settled;
    if (!order.orderKey) throw new FulfillmentPortError("rejected", `ShipStation order ${ref} has no orderKey, so it cannot be cancelled without creating another`);
    const reply = await this.request("POST", "/orders/createorder", { ...order, orderStatus: "cancelled" });
    if (reply.status === 200 || reply.status === 201) {
      const answered = this.order(reply, "POST /orders/createorder");
      const done = this.settled(answered, ref);
      if (done) return done;
      throw new FulfillmentPortError("unavailable", `ShipStation accepted the cancel of order ${ref} but it still reads as ${answered.orderStatus ?? "unknown"}`);
    }
    if (reply.status === 400 || reply.status === 409 || reply.status === 422) {
      // Refused: most likely it shipped (or was cancelled) between the read and the write. The order as it is now decides.
      const now = await this.readOrder(ref);
      if (!now) throw new FulfillmentPortError("not_found", `ShipStation has no order ${ref}`);
      const done = this.settled(now, ref);
      if (done) return done;
    }
    throw failure(this.http, reply, "POST /orders/createorder");
  }

  /** The Shipment of an order that can no longer be cancelled: cancelled (or deleted) is returned, shipped throws. Null while it is still open. */
  private settled(order: ShipStationOrder, ref: string): Shipment | null {
    if ((order.orderStatus ?? "").toLowerCase() === "shipped") throw new FulfillmentPortError("shipped", `ShipStation order ${ref} has already shipped`);
    const shipment = shipStationShipment(order);
    return shipment.status === "cancelled" ? shipment : null;
  }

  private async readOrder(ref: string): Promise<ShipStationOrder | null> {
    if (!/^\d+$/.test(ref)) return null; // ShipStation's order ids are numbers: anything else was never ShipStation's
    const path = `/orders/${encodeURIComponent(ref)}`;
    const reply = await this.request("GET", path);
    if (reply.status === 404) return null;
    if (reply.status !== 200) throw failure(this.http, reply, `GET ${path}`);
    return this.order(reply, `GET ${path}`);
  }

  private async shipmentOf(order: ShipStationOrder): Promise<Shipment> {
    if ((order.orderStatus ?? "").toLowerCase() !== "shipped") return shipStationShipment(order);
    const path = `/shipments?orderId=${encodeURIComponent(String(order.orderId))}&includeShipmentItems=false`;
    const reply = await this.request("GET", path);
    if (reply.status !== 200) throw failure(this.http, reply, "GET /shipments");
    const list = (reply.body as { shipments?: ShipStationShipment[] } | null)?.shipments ?? [];
    const live = list.filter((s) => s && !s.voided && String(s.orderId) === String(order.orderId));
    const latest = live.sort((a, b) => String(b.createDate ?? b.shipDate ?? "").localeCompare(String(a.createDate ?? a.shipDate ?? "")))[0] ?? null;
    return shipStationShipment(order, latest);
  }

  /**
   * The order this key already made, if any. ShipStation lists by order number only (a "starts with" match), so the key is matched here, over
   * every page: a key missed here would reach createorder, which reopens a cancelled order.
   */
  private async byKey(orderKey: string, orderNumber: string): Promise<ShipStationOrder | null> {
    for (let page = 1; page <= 20; page++) {
      const reply = await this.request("GET", `/orders?orderNumber=${encodeURIComponent(orderNumber)}&pageSize=500&page=${page}`);
      if (reply.status !== 200) throw failure(this.http, reply, "GET /orders");
      const found = reply.body as { orders?: ShipStationOrder[]; pages?: number } | null;
      const hit = (found?.orders ?? []).find((o) => o && o.orderKey === orderKey && o.orderId !== undefined && o.orderId !== null);
      if (hit) return hit;
      if (!found?.pages || page >= found.pages) return null;
    }
    throw new FulfillmentPortError("unavailable", `ShipStation lists more than 10000 orders numbered like ${orderNumber}; refusing to create without checking them all`);
  }

  private order(reply: Reply, what: string): ShipStationOrder {
    const o = reply.body as ShipStationOrder | null;
    if (!o || typeof o !== "object" || o.orderId === undefined || o.orderId === null) throw new FulfillmentPortError("unavailable", `ShipStation answered ${what} without an order id`);
    return o;
  }

  private request(method: string, path: string, body?: unknown) {
    return call(this.http, `${this.baseUrl}${path}`, method, body);
  }
}

// ---- webhooks --------------------------------------------------------------------------------------------

const bytes = (raw: string | Uint8Array) => (typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength));
const header = (headers: Record<string, string | undefined>, name: string) => {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name && typeof v === "string") return v;
  return undefined;
};

function signatureBytes(value: string): Buffer | null {
  const v = value.trim().replace(/^sha256=/i, "");
  if (/^[0-9a-f]{64}$/i.test(v)) return Buffer.from(v, "hex");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) {
    const b = Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    return b.length === 32 ? b : null;
  }
  return null;
}

/**
 * Whether the `token` on a native ShipStation callback URL (`https://…/webhook?token=<secret>`) is our secret. ShipStation v1 does not sign its
 * webhooks, so this shared token is what a native delivery has; compared in constant time (both sides hashed first, so length does not leak).
 */
export function verifyShipStationWebhookToken(token: string | null | undefined, secret: string): boolean {
  if (typeof secret !== "string" || !secret || typeof token !== "string" || !token) return false;
  const digest = (v: string) => createHash("sha256").update(v, "utf8").digest();
  return timingSafeEqual(digest(token), digest(secret));
}

/**
 * Whether a ShipStation webhook delivery is ours, by either of two means:
 * - `opts.token`: the `?token=` from a native ShipStation callback URL, checked with `verifyShipStationWebhookToken`;
 * - `x-archway-shipping-signature`: an HMAC-SHA256 of the raw body (hex or base64, optional `sha256=`) from a signing relay in front.
 * Neither makes the body's contents trustworthy on its own: what a SHIP_NOTIFY names is only ever fetched from https://ssapi.shipstation.com
 * (`fetchShipStationShipNotify`), with our credentials.
 */
export function verifyShipStationWebhook(rawBody: string | Uint8Array, headers: Record<string, string | undefined>, secret: string, opts: { token?: string | null } = {}): boolean {
  if (typeof secret !== "string" || !secret) return false;
  const given = header(headers, "x-archway-shipping-signature");
  if (given) {
    const expected = createHmac("sha256", secret).update(bytes(rawBody)).digest();
    if (given.split(",").some((part) => { const b = signatureBytes(part); return b !== null && b.length === expected.length && timingSafeEqual(b, expected); })) return true;
  }
  return verifyShipStationWebhookToken(opts.token, secret);
}

/** The webhook's body: `{ resource_url, resource_type }`. Null for a type Commerce does not follow. */
export function parseShipStationWebhook(payload: unknown): { resourceUrl: string; resourceType: "SHIP_NOTIFY" } | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new FulfillmentPortError("rejected", "a ShipStation webhook body is an object");
  const p = payload as Record<string, unknown>;
  if (p.resource_type !== "SHIP_NOTIFY") return null;
  if (typeof p.resource_url !== "string" || !p.resource_url) throw new FulfillmentPortError("rejected", "a SHIP_NOTIFY webhook names its resource_url");
  return { resourceUrl: p.resource_url, resourceType: "SHIP_NOTIFY" };
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * The one origin a SHIP_NOTIFY resource may be fetched from. `allowedOrigin` replaces ShipStation's (a local test server); in production it is
 * never passed. Refuses other hosts and look-alikes, other schemes and ports, credentials in the URL, and IP literals. Only a loopback
 * `allowedOrigin` (127.0.0.1, [::1], localhost) may be plain http or an IP; any other override is held to https and a host name.
 */
export function validateShipStationResourceUrl(resourceUrl: string, allowedOrigin?: string): URL {
  let url: URL;
  try { url = new URL(resourceUrl); } catch { throw new FulfillmentPortError("rejected", "the SHIP_NOTIFY resource_url is not a URL"); }
  if (url.username || url.password) throw new FulfillmentPortError("rejected", "the SHIP_NOTIFY resource_url must not carry credentials");
  let allowed: URL;
  try { allowed = new URL(allowedOrigin ?? SHIPSTATION_ORIGIN); } catch { throw new FulfillmentPortError("rejected", "the allowed SHIP_NOTIFY origin is not a URL"); }
  const loopback = allowedOrigin !== undefined && allowed.protocol === "http:" && LOOPBACK.has(allowed.hostname);
  if (!loopback) {
    if (url.protocol !== "https:") throw new FulfillmentPortError("rejected", "the SHIP_NOTIFY resource_url must be https");
    if (/^\[|^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) throw new FulfillmentPortError("rejected", "the SHIP_NOTIFY resource_url must not be an IP address");
  }
  if (url.origin !== allowed.origin) throw new FulfillmentPortError("rejected", `the SHIP_NOTIFY resource_url must be on ${allowed.origin}`);
  return url;
}

export type ShipNotify = { orderId: string | null; orderKey: string | null; orderNumber: string | null; shipmentId: string | null; tracking: Tracking; events: (EventInput & { externalId: string })[] };
export type ShipNotifyOptions = { apiKey: string; apiSecret: string; timeoutMs?: number; allowedOrigin?: string; fetch?: typeof fetch };

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : null);
const when = (v: unknown) => { const s = str(v); const d = s ? new Date(s) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };

/** A SHIP_NOTIFY batch as one entry per live (not voided) shipment. A batch can carry shipments of several orders. */
export function normalizeShipNotify(body: unknown): ShipNotify[] {
  const list = (body && typeof body === "object" && Array.isArray((body as { shipments?: unknown }).shipments) ? (body as { shipments: ShipStationShipment[] }).shipments : null);
  if (!list) throw new FulfillmentPortError("rejected", "a SHIP_NOTIFY resource is { shipments: [...] }");
  return list.filter((s) => s && typeof s === "object" && !s.voided).map((s, i) => {
    const shipmentId = str(s.shipmentId);
    const status: ShipmentStatus = "in_transit";
    return {
      orderId: str(s.orderId), orderKey: str(s.orderKey), orderNumber: str(s.orderNumber), shipmentId, tracking: shipStationTracking(s),
      events: [{ ...EMPTY_EVENT, status, message: "Shipped from ShipStation", happenedAt: when(s.createDate) ?? when(s.shipDate), externalId: `shipstation:${shipmentId ?? `${str(s.orderId) ?? "order"}-${i}`}:${status}` }],
    };
  });
}

/** Fetches a SHIP_NOTIFY resource from ShipStation (validated origin, Basic auth, no redirects, a timeout) and normalizes it. */
export async function fetchShipStationShipNotify(resourceUrl: string, opts: ShipNotifyOptions): Promise<ShipNotify[]> {
  const url = validateShipStationResourceUrl(resourceUrl, opts.allowedOrigin);
  if (!opts?.apiKey || !opts.apiSecret) throw new FulfillmentPortError("rejected", "fetching SHIP_NOTIFY needs the ShipStation API key and secret");
  const auth = basic(opts.apiKey, opts.apiSecret);
  const http: Http = { auth, secrets: [opts.apiKey, opts.apiSecret, auth.slice(6)], timeoutMs: opts.timeoutMs ?? 10_000, fetcher: opts.fetch ?? fetch };
  const reply = await call(http, url.href, "GET");
  if (reply.status !== 200) throw failure(http, reply, "GET SHIP_NOTIFY resource");
  return normalizeShipNotify(reply.body);
}
