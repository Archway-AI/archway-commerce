// The fulfilment port: how Commerce asks a warehouse or a 3PL to ship something. Nothing outside this file's adapters knows a provider's API.
// A shop that packs its own parcels uses the provider `manual`, which has no adapter: the person who shipped enters the tracking.
//
// Contract (src/fulfillment/contract.ts holds the tests every adapter must pass):
//   createShipment  idempotent on `reference` (the fulfilment's id): asking again returns the first shipment, it never ships twice.
//   getShipment     the current state, or null for a reference the provider never saw.
//   cancelShipment  stops a shipment that has not left. A shipment already on its way is refused with FulfillmentPortError("shipped").
//                   Cancelling twice is not an error. A reference the provider never saw is "not_found".
//
// ShipBob comes later as a second adapter of this interface; the stub is the one the tests and local development use.
import type { ShipmentStatus } from "../db/schema.ts";
import type { MailingAddress } from "../orders/address.ts";

export type ShipmentLine = { sku: string | null; title: string; variantTitle: string; quantity: number };
export type ShipmentRequest = {
  /** The fulfilment's id: the provider's idempotency key. */
  reference: string;
  orderNumber: number;
  /** Where it goes, as the order keeps it: Shopify's MailingAddress. Null when the order has no address. */
  shipTo: MailingAddress | null;
  lines: ShipmentLine[];
};
export type Tracking = { company: string | null; number: string | null; url: string | null };
export type Shipment = {
  /** The provider's own id for the shipment. */
  ref: string;
  /** Shopify's fulfilment states: pending (accepted, not yet picked), open (being packed), success (shipped), cancelled, failure. */
  status: "pending" | "open" | "success" | "cancelled" | "failure";
  shipmentStatus: ShipmentStatus | null;
  tracking: Tracking;
};

export type FulfillmentPortErrorCode = "shipped" | "not_found" | "rejected" | "unavailable";
export class FulfillmentPortError extends Error {
  readonly code: FulfillmentPortErrorCode;
  constructor(code: FulfillmentPortErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface FulfillmentPort {
  /** The provider's name as stored on a fulfilment (`stub`, later `shipbob`). */
  readonly name: string;
  createShipment(request: ShipmentRequest): Promise<Shipment>;
  getShipment(ref: string): Promise<Shipment | null>;
  cancelShipment(ref: string): Promise<Shipment>;
}

/** The providers a server can ship through, by name. `manual` is never in it. */
export type FulfillmentPorts = Record<string, FulfillmentPort>;
