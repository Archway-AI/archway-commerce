import { createPublicKey, verify } from "node:crypto";
import type { ShipmentStatus } from "../../db/schema.ts";
import type { CarrierEvent, CarrierTrackOptions, CarrierTrackingPort } from "../carrier-port.ts";
import { detectCarrier, normalizeNumber, type CarrierKey } from "../carriers.ts";
import { carrierKey, chronological, date, digest, getTracking, object, string, type TrackingConfig, validHmac, webhook } from "./tracking.ts";

const statuses = new Map<string, ShipmentStatus>([
  ["AC", "carrier_picked_up"], ["NY", "label_purchased"], ["IT", "in_transit"], ["DE", "delivered"],
  ["EX", "failure"], ["UN", "confirmed"], ["AT", "attempted_delivery"], ["SP", "ready_for_pickup"],
]);

// Only these codes are decisive. IT, EX and UN are coarse: a description refines them (EX "Severe weather has delayed delivery" is delayed, not a
// terminal failure that would stop polling), and a bare EX still reads as failure.
const AUTHORITATIVE = new Set(["DE", "SP", "AT", "AC", "NY"]);
// An exception is refined only to a status that is still an exception of sorts. Anything else ("damaged, arrived at return facility", "accepted for
// return to sender") stays failure: a word like "arrived" or "accepted" never downgrades it to in_transit or carrier_picked_up.
const EXCEPTION_REFINEMENTS: ReadonlySet<ShipmentStatus> = new Set(["delayed", "attempted_delivery", "ready_for_pickup"]);

// Carrier scans frequently have a null status_code. The package summary describes only the newest scan.
const descriptions: [RegExp, ShipmentStatus][] = [
  [/available for pickup|ready for pickup|collection location/i, "ready_for_pickup"],
  [/attempted delivery|delivery attempt/i, "attempted_delivery"],
  [/delay/i, "delayed"],
  [/out[ -]for[ -]delivery/i, "out_for_delivery"],
  [/^delivered\b/i, "delivered"],
  [/picked up|^pickup\b|accepted/i, "carrier_picked_up"],
  [/label (created|printed)/i, "label_printed"],
  [/in transit|departed|arrived at/i, "in_transit"],
];

function scans(data: Record<string, unknown>, key: CarrierKey): CarrierEvent[] {
  const rows = Array.isArray(data.events) && data.events.length ? data.events : [data];
  const timed = rows.map(object).map(scan => ({
    scan, at: date(scan.occurred_at ?? scan.carrier_occurred_at ?? scan.actual_delivery_date ?? scan.updated_at),
  }));
  const newest = timed.reduce((time, { at }) => Math.max(time, at?.getTime() ?? -Infinity), -Infinity);
  const events: CarrierEvent[] = [];
  for (const { scan, at } of timed) {
    if (!at) continue;
    const message = string(scan.description) || string(scan.event_description) || string(scan.status_description) || string(scan.carrier_status_description);
    const code = string(scan.status_code) || (at.getTime() === newest ? string(data.status_code) : "");
    const mapped = statuses.get(code);
    const refined = descriptions.find(([pattern]) => pattern.test(message))?.[1];
    const status = mapped && AUTHORITATIVE.has(code)
      ? mapped
      : code === "EX"
        ? (refined && EXCEPTION_REFINEMENTS.has(refined) ? refined : mapped)
        : refined ?? mapped;
    if (!status) continue;
    events.push({
      externalId: string(scan.event_id) || string(scan.id) || `se:${key}:${status}:${at.toISOString()}:${digest(string(scan.event_code), message)}`,
      status, happenedAt: at, message: message || undefined, estimatedDeliveryAt: date(data.estimated_delivery_date),
      city: string(scan.city_locality) || undefined, province: string(scan.state_province) || undefined,
      country: string(scan.country_code) || undefined, zip: string(scan.postal_code) || undefined,
      latitude: typeof scan.latitude === "number" ? scan.latitude : undefined,
      longitude: typeof scan.longitude === "number" ? scan.longitude : undefined,
    });
  }
  return events;
}

export class ShipEngineTracking implements CarrierTrackingPort {
  readonly carrier;
  readonly #config: TrackingConfig;
  constructor(config: TrackingConfig) {
    this.carrier = config.carrier;
    this.#config = config;
  }

  async track(trackingNumber: string, opts: CarrierTrackOptions = {}) {
    const { baseUrl = "https://api.shipengine.com", apiKey, timeoutMs } = this.#config;
    const url = new URL("/v1/tracking", baseUrl);
    const number = normalizeNumber(trackingNumber);
    url.searchParams.set("carrier_code", this.carrier);
    url.searchParams.set("tracking_number", number);
    const data = object(await getTracking(url, { "API-Key": apiKey }, timeoutMs, opts.timeoutMs));
    if (data.tracking_number && normalizeNumber(string(data.tracking_number)) !== number) return [];
    if (data.carrier_code && carrierKey(data.carrier_code) !== this.carrier) return [];
    return chronological(scans(data, this.carrier), opts.since);
  }
}

const MAX_WEBHOOK_TIMESTAMP_SKEW_MS = 5 * 60_000;

function parseShipEngineTimestamp(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d{9,11}$/.test(trimmed)) return Number(trimmed) * 1000;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function verifyShipEngineWebhook(
  rawBody: string | Uint8Array,
  headers: Headers,
  secret: string,
  now: number = Date.now(),
): boolean {
  const trimmedSecret = secret.trim();
  if (!trimmedSecret) return false;
  if (trimmedSecret.startsWith("-----BEGIN")) {
    const sigHeader = (headers.get("x-shipengine-rsa-sha256-signature") ?? headers.get("x-shipengine-signature"))?.trim();
    if (!sigHeader || !/^[A-Za-z0-9+/]+={0,2}$/.test(sigHeader)) return false;
    const rawBytes = typeof rawBody === "string"
      ? Buffer.from(rawBody, "utf8")
      : Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
    const timestampHeader = headers.get("x-shipengine-timestamp");
    let signedPayload: Buffer = rawBytes;
    if (timestampHeader !== null) {
      const tsMs = parseShipEngineTimestamp(timestampHeader);
      if (tsMs === null || Math.abs(now - tsMs) > MAX_WEBHOOK_TIMESTAMP_SKEW_MS) return false;
      signedPayload = Buffer.concat([Buffer.from(`${timestampHeader.trim()}.`, "utf8"), rawBytes]);
    }
    try {
      const publicKey = createPublicKey(trimmedSecret);
      if (publicKey.type !== "public" || publicKey.asymmetricKeyType !== "rsa") return false;
      const sigBytes = Buffer.from(sigHeader, "base64");
      if (sigBytes.length === 0) return false;
      return verify("RSA-SHA256", signedPayload, publicKey, sigBytes);
    } catch {
      return false;
    }
  }
  const signature = headers.get("x-archway-shipping-signature");
  return validHmac(rawBody, signature?.replace(/^sha256=/, ""), secret);
}

export function parseShipEngineWebhook(payload: unknown) {
  const envelope = object(payload);
  if (envelope.resource_type && envelope.resource_type !== "API_TRACK") return null;
  const data = object(envelope.data ?? envelope);
  const number = normalizeNumber(string(data.tracking_number));
  // Some API_TRACK envelopes include the code only in resource_url. Never fetch this URL.
  const code = data.carrier_code ?? URL.parse(string(envelope.resource_url))?.searchParams.get("carrier_code");
  const key = code ? carrierKey(code) : detectCarrier(number)?.carrier.key;
  return key ? webhook(number, key, scans(data, key)) : null;
}
