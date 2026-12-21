import type { ShipmentStatus } from "../../db/schema.ts";
import type { CarrierEvent, CarrierTrackOptions, CarrierTrackingPort } from "../carrier-port.ts";
import { normalizeNumber } from "../carriers.ts";
import { carrierKey, chronological, date, digest, getTracking, object, string, type TrackingConfig, validHmac, webhook } from "./tracking.ts";

const statuses = new Map<string, ShipmentStatus>([
  ["pre_transit", "label_purchased"], ["in_transit", "in_transit"], ["out_for_delivery", "out_for_delivery"],
  ["delivered", "delivered"], ["available_for_pickup", "ready_for_pickup"], ["return_to_sender", "failure"],
  ["failure", "failure"], ["cancelled", "failure"], ["error", "failure"],
]);
const details = new Map<string, ShipmentStatus>([
  ["arrived_at_pickup_location", "ready_for_pickup"], ["delivery_attempted", "attempted_delivery"],
  ["delayed", "delayed"], ["weather_delay", "delayed"], ["picked_up", "carrier_picked_up"],
  ["received_by_carrier", "carrier_picked_up"], ["out_for_delivery", "out_for_delivery"],
]);

function scans(tracker: Record<string, unknown>): CarrierEvent[] {
  const history = tracker.tracking_details;
  const summary = !Array.isArray(history) || !history.length;
  const rows = summary ? [{ ...tracker, datetime: tracker.updated_at }] : history;
  const events: CarrierEvent[] = [];
  for (const item of rows) {
    const scan = object(item);
    const rawStatus = string(scan.status);
    const primary = statuses.get(rawStatus);
    const status = primary === "delivered" || primary === "failure" ? primary : details.get(string(scan.status_detail)) ?? primary;
    const happenedAt = date(scan.datetime);
    if (!status || !happenedAt) continue;
    const message = string(scan.message);
    const location = object(scan.tracking_location);
    events.push({
      externalId: summary
        ? `ep:summary:${string(tracker.id)}:${status}`
        : string(scan.id) || `ep:${digest(rawStatus, status, happenedAt.toISOString(), message)}`,
      status, happenedAt, message: message || undefined, estimatedDeliveryAt: date(tracker.est_delivery_date),
      city: string(location.city) || undefined, province: string(location.state) || undefined,
      country: string(location.country) || undefined, zip: string(location.zip) || undefined,
    });
  }
  return events;
}

export class EasyPostTracking implements CarrierTrackingPort {
  readonly carrier;
  readonly #config: TrackingConfig;
  constructor(config: TrackingConfig) {
    this.carrier = config.carrier;
    this.#config = config;
  }

  async track(trackingNumber: string, opts: CarrierTrackOptions = {}) {
    const { baseUrl = "https://api.easypost.com", apiKey, timeoutMs } = this.#config;
    const url = new URL("/v2/trackers", baseUrl);
    const number = normalizeNumber(trackingNumber);
    url.searchParams.set("tracking_code", number);
    const response = await getTracking(url, { Authorization: "Basic " + Buffer.from(apiKey + ":").toString("base64") }, timeoutMs, opts.timeoutMs);
    const trackers = object(response).trackers;
    if (!Array.isArray(trackers)) return [];
    // Tracking numbers can be recycled. Use the newest matching tracker, never combine histories.
    const tracker = trackers.map(object).find(t => normalizeNumber(string(t.tracking_code)) === number && carrierKey(t.carrier) === this.carrier);
    return tracker ? chronological(scans(tracker), opts.since) : [];
  }
}

export function verifyEasyPostWebhook(rawBody: string | Uint8Array, headers: Headers, secret: string) {
  const signature = headers.get("x-hmac-signature")?.match(/^hmac-sha256-hex=([\da-fA-F]{64})$/);
  return validHmac(rawBody, signature?.[1], secret);
}

export function parseEasyPostWebhook(payload: unknown) {
  const event = object(payload);
  if (event.description !== "tracker.updated" && event.description !== "tracker.created") return null;
  const tracker = object(event.result);
  return webhook(normalizeNumber(string(tracker.tracking_code)), carrierKey(tracker.carrier), scans(tracker));
}

/**
 * What a verified event says about a managed account: whose it is, its mode, and the refund it completed, if it is one. EasyPost buys a label as a
 * shipment, so a refund's shipment_id is the label's id. Null for an event that names no account or mode.
 */
export function parseEasyPostAccountEvent(payload: unknown) {
  const event = object(payload);
  const accountId = string(event.user_id);
  const mode = event.mode === "production" ? "live" as const : event.mode === "test" ? "test" as const : null;
  if (!accountId || !mode) return null;
  const refund = object(event.result);
  const providerLabelId = event.description === "refund.successful" ? string(refund.shipment_id) : "";
  return { accountId, mode, refund: providerLabelId ? { id: string(refund.id) || null, providerLabelId } : null };
}
