// Polling and webhook adapters share stable event ids so retries record each scan once.
import type { EventInput } from "./events.ts";
import type { ShipmentStatus } from "../db/schema.ts";

export type CarrierEvent = {
  /** The carrier's id for this event; stable across asks. */
  externalId: string;
  status: ShipmentStatus;
  message?: string;
  happenedAt: Date;
  estimatedDeliveryAt?: Date;
  address1?: string; city?: string; province?: string; country?: string; zip?: string; latitude?: number; longitude?: number;
};

/** Polls and pushes write exactly the same event payload for a scan. */
export function carrierEventInput(e: CarrierEvent): EventInput & { externalId: string; happenedAt: Date } {
  return {
    externalId: e.externalId, status: e.status, happenedAt: e.happenedAt, message: e.message ?? null,
    estimatedDeliveryAt: e.estimatedDeliveryAt ?? null, address1: e.address1 ?? null, city: e.city ?? null,
    province: e.province ?? null, country: e.country ?? null, zip: e.zip ?? null,
    latitude: e.latitude ?? null, longitude: e.longitude ?? null,
  };
}

export class CarrierPortError extends Error {
  readonly code: "unavailable" | "rate_limited" | "rejected";
  constructor(code: "unavailable" | "rate_limited" | "rejected", message: string) { super(message); this.code = code; }
}

export type CarrierTrackOptions = { since?: Date; timeoutMs?: number };

export interface CarrierTrackingPort {
  /** The carrier this adapter speaks to, as carriers.ts names it (`ups`, `usps`, ...). */
  readonly carrier: string;
  /** The parcel's events, oldest first. An unknown number has none. `since` leaves out what happened before it. */
  track(trackingNumber: string, opts?: CarrierTrackOptions): Promise<CarrierEvent[]>;
}

/** The adapters this process holds, by carrier key. */
export type CarrierPorts = Record<string, CarrierTrackingPort>;
