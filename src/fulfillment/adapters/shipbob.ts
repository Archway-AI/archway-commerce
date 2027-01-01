// ShipBob as a fulfilment provider (src/fulfillment/port.ts), over ShipBob's REST API 1.0 with native fetch. No SDK.
//
// Idempotency: ShipBob refuses a second order with the same `reference_id` (409, or 422 naming the reference). The adapter sends the fulfilment's
// id as `reference_id` and, when ShipBob says it already has it, reads the order it has by `ReferenceIds` instead of creating another: never twice.
//
// Errors: 400/401/403/422 are `rejected` (the request or the credentials are wrong; retrying will not help), 429/5xx/network/timeout are
// `unavailable` (retry later). A message never carries the token.
//
// Webhooks: `verifyShipBobWebhook` checks the HMAC-SHA256 of the raw body (`shipbob-signature`, hex or base64, optional `sha256=`), or the
// Standard Webhooks form (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`). `parseShipBobWebhook` turns a delivery into
// shipment events with deterministic external ids, so the same delivery recorded twice is one event (src/fulfillment/events.ts).
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ShipmentStatus } from "../../db/schema.ts";
import { carrierByCompany, resolveTracking } from "../carriers.ts";
import { EMPTY_EVENT } from "../events.ts";
import type { EventInput } from "../events.ts";
import { FulfillmentPortError } from "../port.ts";
import type { FulfillmentPort, Shipment, ShipmentRequest, Tracking } from "../port.ts";
import { MAX_RESPONSE_BYTES, readBoundedResponseText, ResponseTooLarge } from "./tracking.ts";

/** ShipBob's API hosts. A sandbox token only works on the sandbox host, a production token only on the production host. */
export const SHIPBOB_HOSTS = { production: "https://api.shipbob.com", sandbox: "https://sandbox-api.shipbob.com" } as const;
export type ShipBobEnvironment = keyof typeof SHIPBOB_HOSTS;

/** The host for a stored shipping.shipbobEnvironment: sandbox only when it says so exactly, production otherwise (unset, or anything else). */
export const shipBobBaseUrl = (environment: string | undefined): string => environment === "sandbox" ? SHIPBOB_HOSTS.sandbox : SHIPBOB_HOSTS.production;

/** `baseUrl` (a test's local server) wins over `environment`; production when neither is set. */
export type ShipBobConfig = {
  token: string; channelId?: string | number; environment?: ShipBobEnvironment; baseUrl?: string; timeoutMs?: number; shippingMethod?: string; fetch?: typeof fetch;
};

type ShipBobTracking = { carrier?: string | null; tracking_number?: string | null; tracking_url?: string | null; shipping_date?: string | null };
type ShipBobShipment = { id?: number | string; order_id?: number | string; reference_id?: string; status?: string; status_details?: unknown; tracking?: ShipBobTracking | null; delivery_date?: string | null; actual_fulfillment_date?: string | null };
type ShipBobOrder = { id: number | string; reference_id?: string; order_number?: string; status?: string; shipments?: ShipBobShipment[] | null };

const SHIPPED_SHIPMENT = new Set(["completed", "labeledcreated", "delivered"]);

/** ShipBob's tracking as Commerce keeps it: Shopify's company names, the carrier's own page when the carrier is known. */
export function shipBobTracking(t: ShipBobTracking | null | undefined): Tracking {
  const number = t?.tracking_number?.trim() || null;
  if (!number) return { company: null, number: null, url: null };
  const raw = t?.carrier?.trim() || null;
  const known = carrierByCompany(raw);
  const r = resolveTracking({ trackingNumber: number, ...(raw ? { trackingCompany: known?.company ?? raw } : {}), ...(!known && t?.tracking_url ? { trackingUrl: t.tracking_url } : {}) });
  return { company: r.trackingCompany, number: r.trackingNumber, url: r.trackingUrl };
}

const isDelivered = (s: ShipBobShipment) => (s.status ?? "").toLowerCase() === "delivered" || Boolean(s.delivery_date);

/** A ShipBob order as Commerce's Shipment. The order's state wins; its shipments tell whether something has left and how far it got. */
export function shipBobShipment(order: ShipBobOrder): Shipment {
  const shipments = order.shipments ?? [];
  const live = shipments.filter((s) => (s.status ?? "").toLowerCase() !== "cancelled");
  const tracked = live.find((s) => s.tracking?.tracking_number) ?? null;
  const tracking = shipBobTracking(tracked?.tracking);
  const ref = String(order.id);
  const orderStatus = (order.status ?? "").toLowerCase();
  if (orderStatus === "cancelled" || (shipments.length > 0 && live.length === 0)) return { ref, status: "cancelled", shipmentStatus: null, tracking };
  const left = live.filter((s) => SHIPPED_SHIPMENT.has((s.status ?? "").toLowerCase()));
  if (left.length || ["completed", "fulfilled", "partiallyfulfilled"].includes(orderStatus)) {
    const delivered = left.length > 0 && left.every(isDelivered);
    const labelOnly = left.length > 0 && left.every((s) => (s.status ?? "").toLowerCase() === "labeledcreated");
    const shipmentStatus: ShipmentStatus = delivered ? "delivered" : labelOnly ? "label_purchased" : "in_transit";
    return { ref, status: "success", shipmentStatus, tracking };
  }
  if (orderStatus === "exception" || live.some((s) => (s.status ?? "").toLowerCase() === "exception")) return { ref, status: "failure", shipmentStatus: null, tracking };
  if (orderStatus === "importreview" || live.some((s) => (s.status ?? "").toLowerCase() === "importreview")) return { ref, status: "pending", shipmentStatus: null, tracking };
  return { ref, status: "open", shipmentStatus: null, tracking };
}

/** The ShipBob order for a request. Refuses what ShipBob would refuse, before any call. */
export function shipBobOrderBody(request: ShipmentRequest, shippingMethod = "Standard") {
  if (!request.lines.length) throw new FulfillmentPortError("rejected", "a shipment needs at least one line");
  for (const [i, line] of request.lines.entries()) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1) throw new FulfillmentPortError("rejected", `line ${i + 1} needs a whole quantity of at least 1`);
    if (!line.sku?.trim()) throw new FulfillmentPortError("rejected", `line ${i + 1} has no SKU; ShipBob matches products by SKU`);
    if (!line.title?.trim()) throw new FulfillmentPortError("rejected", `line ${i + 1} has no title`);
  }
  const to = request.shipTo;
  if (!to) throw new FulfillmentPortError("rejected", "a ShipBob shipment needs an address to ship to");
  if (!to.address1 || !to.city || !to.countryCode) throw new FulfillmentPortError("rejected", "the address to ship to needs address1, city and country");
  const name = to.name ?? ([to.firstName, to.lastName].filter(Boolean).join(" ") || to.company);
  if (!name) throw new FulfillmentPortError("rejected", "the address to ship to needs a name");
  return {
    reference_id: request.reference,
    order_number: String(request.orderNumber),
    type: "DTC",
    shipping_method: shippingMethod,
    recipient: {
      name,
      phone_number: to.phone,
      address: { address1: to.address1, address2: to.address2, company_name: to.company, city: to.city, state: to.provinceCode ?? to.province, country: to.countryCode, zip_code: to.zip },
    },
    products: request.lines.map((line) => ({
      reference_id: line.sku!.trim(), sku: line.sku!.trim(),
      name: line.variantTitle && line.variantTitle !== "Default Title" ? `${line.title} - ${line.variantTitle}` : line.title,
      quantity: line.quantity,
    })),
  };
}

type Reply = { status: number; body: unknown; text: string };

export class ShipBobFulfillmentProvider implements FulfillmentPort {
  readonly name = "shipbob";
  private readonly token: string;
  private readonly channelId: string | null;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly shippingMethod: string;
  private readonly fetcher: typeof fetch;

  constructor(config: ShipBobConfig) {
    if (typeof config?.token !== "string" || !config.token.trim()) throw new Error("ShipBob needs an API token");
    this.token = config.token.trim();
    this.channelId = config.channelId === undefined || config.channelId === null || config.channelId === "" ? null : String(config.channelId);
    this.baseUrl = (config.baseUrl ?? shipBobBaseUrl(config.environment)).replace(/\/+$/, "");
    this.timeoutMs = config.timeoutMs ?? 10_000;
    this.shippingMethod = config.shippingMethod ?? "Standard";
    this.fetcher = config.fetch ?? fetch;
  }

  async createShipment(request: ShipmentRequest): Promise<Shipment> {
    const body = shipBobOrderBody(request, this.shippingMethod);
    const reply = await this.call("POST", "/1.0/order", body);
    if (reply.status === 200 || reply.status === 201) return shipBobShipment(this.order(reply, "POST /1.0/order"));
    if (reply.status === 409 || (reply.status === 422 && /reference/i.test(reply.text) && /(exist|duplicate|already|unique)/i.test(reply.text))) {
      const existing = await this.byReference(request.reference);
      if (existing) return shipBobShipment(existing);
      // ShipBob says it has this reference but does not list it yet: retry later rather than give the fulfilment up for good.
      throw new FulfillmentPortError("unavailable", `ShipBob already has an order for reference ${request.reference} but does not list it yet`);
    }
    throw this.failure(reply, "POST /1.0/order");
  }

  async getShipment(ref: string): Promise<Shipment | null> {
    if (!/^\d+$/.test(ref)) return null; // ShipBob's order ids are numbers: anything else was never ShipBob's
    const path = `/1.0/order/${encodeURIComponent(ref)}`;
    const reply = await this.call("GET", path);
    if (reply.status === 404) return null;
    if (reply.status === 200) return shipBobShipment(this.order(reply, `GET ${path}`));
    throw this.failure(reply, `GET ${path}`);
  }

  async cancelShipment(ref: string): Promise<Shipment> {
    if (!/^\d+$/.test(ref)) throw new FulfillmentPortError("not_found", `ShipBob has no order ${ref}`);
    const path = `/1.0/order/${encodeURIComponent(ref)}/cancel`;
    const reply = await this.call("POST", path);
    if (reply.status === 404) throw new FulfillmentPortError("not_found", `ShipBob has no order ${ref}`);
    if (reply.status === 200 || reply.status === 201 || reply.status === 204) {
      // A 2xx only says ShipBob took the request: each shipment's own result, and the order read back, say whether it was cancelled.
      const raw = (reply.body as { canceled_shipment_results?: unknown } | null)?.canceled_shipment_results;
      const results = (Array.isArray(raw) ? raw : []) as { is_success?: boolean; reason?: string }[];
      const now = await this.getShipment(ref);
      if (!now) throw new FulfillmentPortError("not_found", `ShipBob has no order ${ref}`);
      if (now.status === "success") throw new FulfillmentPortError("shipped", `ShipBob order ${ref} has already shipped`);
      const failed = results.filter((r) => r?.is_success === false);
      if (failed.length) {
        const reason = failed.map((r) => (typeof r.reason === "string" ? r.reason.trim() : "")).filter(Boolean).join("; ").slice(0, 200);
        if (/\b(shipped|label(?:l?ed)?|fulfilled)\b/i.test(reason)) throw new FulfillmentPortError("shipped", `ShipBob could not cancel order ${ref}: ${reason}`);
        throw new FulfillmentPortError("rejected", reason ? `ShipBob could not cancel order ${ref}: ${reason}` : "ShipBob did not cancel all shipments");
      }
      if (now.status === "cancelled") return now;
      if (results.length > 0 && results.every((r) => r?.is_success === true)) return { ...now, status: "cancelled", shipmentStatus: null };
      throw new FulfillmentPortError("unavailable", `ShipBob accepted the cancel of order ${ref} but it still reads as ${now.status}`);
    }
    if (reply.status === 400 || reply.status === 409 || reply.status === 422) {
      const now = await this.getShipment(ref);
      if (!now) throw new FulfillmentPortError("not_found", `ShipBob has no order ${ref}`);
      if (now.status === "cancelled") return now;
      if (now.status === "success") throw new FulfillmentPortError("shipped", `ShipBob order ${ref} has already shipped`);
      throw this.failure(reply, `POST ${path}`);
    }
    throw this.failure(reply, `POST ${path}`);
  }

  private async byReference(reference: string): Promise<ShipBobOrder | null> {
    const path = `/1.0/order?ReferenceIds=${encodeURIComponent(reference)}`;
    const reply = await this.call("GET", path);
    if (reply.status !== 200) throw this.failure(reply, "GET /1.0/order?ReferenceIds");
    const list = Array.isArray(reply.body) ? (reply.body as ShipBobOrder[]) : [];
    return list.find((o) => o && o.reference_id === reference && o.id !== undefined) ?? null;
  }

  private order(reply: Reply, what: string): ShipBobOrder {
    const o = reply.body as ShipBobOrder | null;
    if (!o || typeof o !== "object" || o.id === undefined || o.id === null) throw new FulfillmentPortError("unavailable", `ShipBob answered ${what} without an order id`);
    return o;
  }

  private async call(method: string, path: string, body?: unknown): Promise<Reply> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.channelId) headers.shipbob_channel_id = this.channelId;
    let res: Response;
    try {
      res = await this.fetcher(`${this.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new FulfillmentPortError("unavailable", timeout ? `ShipBob did not answer ${method} ${path.split("?")[0]} within ${this.timeoutMs} ms` : `ShipBob could not be reached for ${method} ${path.split("?")[0]}`);
    }
    let text = "";
    try {
      text = await readBoundedResponseText(res, MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof ResponseTooLarge) {
        throw new FulfillmentPortError("unavailable", `ShipBob response for ${method} ${path.split("?")[0]} exceeded ${MAX_RESPONSE_BYTES} bytes`);
      }
      /* an unread body is an empty one */
    }
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed, text };
  }

  private failure(reply: Reply, what: string): FulfillmentPortError {
    const detail = redact(reply.text, this.token).slice(0, 200);
    const suffix = detail ? `: ${detail}` : "";
    if (reply.status === 401 || reply.status === 403) return new FulfillmentPortError("rejected", `ShipBob refused the credentials for ${what} (${reply.status})`);
    if (reply.status === 429 || reply.status >= 500) return new FulfillmentPortError("unavailable", `ShipBob is unavailable for ${what} (${reply.status})`);
    if (reply.status >= 400) return new FulfillmentPortError("rejected", `ShipBob rejected ${what} (${reply.status})${suffix}`);
    return new FulfillmentPortError("unavailable", `ShipBob answered ${what} with an unexpected ${reply.status}`);
  }
}

const redact = (text: string, secret: string) => (secret ? text.split(secret).join("[redacted]") : text);

// ---- webhooks --------------------------------------------------------------------------------------------

const bytes = (raw: string | Uint8Array) => (typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength));
const header = (headers: Record<string, string | undefined>, name: string) => {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name && typeof v === "string") return v;
  return undefined;
};
const same = (a: Buffer, b: Buffer) => a.length === b.length && a.length > 0 && timingSafeEqual(a, b);

/** The bytes a signature header names: hex (64 characters) or base64, with an optional `sha256=` in front. Null when it is neither. */
export function signatureBytes(value: string): Buffer | null {
  const v = value.trim().replace(/^sha256=/i, "");
  if (/^[0-9a-f]{64}$/i.test(v)) return Buffer.from(v, "hex");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) {
    const b = Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    return b.length === 32 ? b : null;
  }
  return null;
}

/** Whether a ShipBob delivery is ShipBob's. `toleranceSeconds` bounds the Standard Webhooks timestamp. */
export function verifyShipBobWebhook(rawBody: string | Uint8Array, headers: Record<string, string | undefined>, secret: string, opts: { now?: number; toleranceSeconds?: number } = {}): boolean {
  if (typeof secret !== "string" || !secret) return false;
  const body = bytes(rawBody);
  const plain = header(headers, "shipbob-signature") ?? header(headers, "x-shipbob-signature");
  if (plain) {
    const expected = createHmac("sha256", secret).update(body).digest();
    return plain.split(",").some((part) => { const given = signatureBytes(part); return given !== null && same(given, expected); });
  }
  const id = header(headers, "webhook-id");
  const ts = header(headers, "webhook-timestamp");
  const sig = header(headers, "webhook-signature");
  if (!id || !ts || !sig || !/^\d+$/.test(ts)) return false;
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  if (Math.abs(now - Number(ts)) > (opts.toleranceSeconds ?? 300)) return false;
  const key = secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : Buffer.from(secret, "utf8");
  if (key.length === 0) return false; // "whsec_" with nothing (or no base64) after it: an empty HMAC key anyone could sign with
  const expected = createHmac("sha256", key).update(Buffer.concat([Buffer.from(`${id}.${ts}.`, "utf8"), body])).digest();
  return sig.split(/\s+/).some((part) => {
    const [version, value] = part.split(",", 2);
    const given = version === "v1" && value ? signatureBytes(value) : null;
    return given !== null && same(given, expected);
  });
}

export type ShipBobTopic = "order.shipped" | "order.shipment.delivered" | "order.shipment.exception" | "order.shipment.cancelled" | "order.shipment.on_hold";
export type ShipBobWebhook = { topic: ShipBobTopic; referenceId: string | null; providerRef: string | null; tracking: Tracking; events: (EventInput & { externalId: string })[] };

const TOPICS: Record<string, ShipBobTopic> = {
  "order.shipped": "order.shipped", order_shipped: "order.shipped",
  "order.shipment.delivered": "order.shipment.delivered", shipment_delivered: "order.shipment.delivered",
  "order.shipment.exception": "order.shipment.exception", shipment_exception: "order.shipment.exception",
  "order.shipment.cancelled": "order.shipment.cancelled", shipment_cancelled: "order.shipment.cancelled",
  "order.shipment.on_hold": "order.shipment.on_hold", shipment_onhold: "order.shipment.on_hold",
};

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : null);
const when = (v: unknown) => { const s = str(v); const d = s ? new Date(s) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
const detailText = (v: unknown): string | null => {
  if (typeof v === "string") return v.slice(0, 1000) || null;
  if (Array.isArray(v)) return v.map((d) => (d && typeof d === "object" ? str((d as Record<string, unknown>).description) ?? str((d as Record<string, unknown>).name) : str(d))).filter(Boolean).join("; ").slice(0, 1000) || null;
  return null;
};

/**
 * A ShipBob webhook delivery as shipment events. `topic` is the `shipbob-topic` header when the body does not name it. Null for a topic Commerce
 * does not follow; a malformed body of a followed topic is `rejected`.
 */
export function parseShipBobWebhook(payload: unknown, topic?: string): ShipBobWebhook | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new FulfillmentPortError("rejected", "a ShipBob webhook body is an object");
  const p = payload as Record<string, unknown>;
  const named = TOPICS[(str(p.topic) ?? str(topic) ?? "").toLowerCase()];
  if (!named) return null;
  const data = (p.data && typeof p.data === "object" && !Array.isArray(p.data) ? p.data : p) as Record<string, unknown>;
  const order = (data.order && typeof data.order === "object" ? data.order : null) as Record<string, unknown> | null;

  if (named === "order.shipped") {
    const shipments = (Array.isArray(data.shipments) ? data.shipments : []) as ShipBobShipment[];
    const providerRef = str(data.id) ?? str(data.order_id);
    if (!providerRef) throw new FulfillmentPortError("rejected", "a ShipBob order.shipped body names the order id");
    // Only shipments that have left (a shipped status or a tracking number): a sibling still Processing or OnHold has not.
    const live = shipments.filter((s) => {
      const status = (s.status ?? "").toLowerCase();
      return status !== "cancelled" && (SHIPPED_SHIPMENT.has(status) || Boolean(s.tracking?.tracking_number?.trim()));
    });
    const events = live.map((s, i) => ({
      ...EMPTY_EVENT, status: "in_transit" as const, message: "Shipped by ShipBob",
      happenedAt: when(s.tracking?.shipping_date) ?? when(s.actual_fulfillment_date), externalId: `shipbob:${str(s.id) ?? `${providerRef}-${i}`}:in_transit`,
    }));
    return { topic: named, referenceId: str(data.reference_id), providerRef, tracking: shipBobTracking(live.find((s) => s.tracking?.tracking_number)?.tracking), events };
  }

  const shipmentId = str(data.id) ?? str(data.shipment_id);
  if (!shipmentId) throw new FulfillmentPortError("rejected", `a ShipBob ${named} body names the shipment id`);
  const providerRef = str(data.order_id) ?? (order ? str(order.id) : null);
  const referenceId = str(data.reference_id) ?? (order ? str(order.reference_id) : null);
  const tracking = shipBobTracking(data.tracking as ShipBobTracking | undefined);
  const event = (status: ShipmentStatus, message: string | null, happenedAt: Date | null) => [{ ...EMPTY_EVENT, status, message, happenedAt, externalId: `shipbob:${shipmentId}:${status}` }];
  const events =
    named === "order.shipment.delivered" ? event("delivered", "Delivered", when(data.delivery_date) ?? when(data.updated_date))
    : named === "order.shipment.exception" ? event("failure", detailText(data.status_details) ?? "ShipBob reported an exception", when(data.updated_date))
    : [];
  return { topic: named, referenceId, providerRef, tracking, events };
}
