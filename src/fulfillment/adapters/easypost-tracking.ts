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

/** EasyPost's events that carry a carrier's change to a shipment's postage after it was bought. Assumed shapes; see parseEasyPostAdjustment. */
const ADJUSTMENT_EVENTS: ReadonlySet<string> = new Set(["shipment.postage_adjusted", "shipment.invoice.created", "shipment.invoice.updated"]);
const GRAMS_PER_OUNCE = 28.349523125;

const grams = (ounces: unknown) => {
  const value = typeof ounces === "number" ? ounces : Number(string(ounces));
  return Number.isFinite(value) && value > 0 ? Math.round(value * GRAMS_PER_OUNCE) : null;
};

/**
 * A carrier's reweigh or postage adjustment of a bought label, from a verified EasyPost event (managed or the shop's own key). The shipment is the label
 * (EasyPost buys a label as a shipment, so its id is the label's), and the adjustment is under `result.postage_adjustment` (or `result.adjustment`): its id
 * (the reference the ledger keeps one entry for), a signed decimal `amount` (a surcharge, or a credit when negative), `currency`, `reason`, and the
 * `declared_weight` and `actual_weight` in ounces, as EasyPost weighs. Null for any other event, or one with no shipment, no amount or no way to tell it
 * from a repeat (no adjustment id and no event id).
 */
export function parseEasyPostAdjustment(payload: unknown) {
  const event = object(payload);
  if (!ADJUSTMENT_EVENTS.has(string(event.description))) return null;
  const shipment = object(event.result);
  const adjustment = object(shipment.postage_adjustment ?? shipment.adjustment);
  const providerLabelId = string(shipment.id);
  const amount = typeof adjustment.amount === "number" ? String(adjustment.amount) : string(adjustment.amount);
  const reference = string(adjustment.id) || (string(event.id) ? `ep:${string(event.id)}` : "");
  if (!providerLabelId || !amount || !reference) return null;
  return {
    providerLabelId, reference, amount, currency: string(adjustment.currency).toUpperCase() || null, reason: string(adjustment.reason).slice(0, 500) || null,
    declaredWeightGrams: grams(adjustment.declared_weight), actualWeightGrams: grams(adjustment.actual_weight),
  };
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
