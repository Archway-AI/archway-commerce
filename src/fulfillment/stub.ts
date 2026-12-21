// The stub fulfilment provider: keeps shipments in memory, ships nothing, calls no one. For tests and local development.
// `advance` plays the warehouse: it moves a shipment on the way a real provider's webhook would.
import { FulfillmentPortError } from "./port.ts";
import type { FulfillmentPort, Shipment, ShipmentRequest } from "./port.ts";

type Stored = { shipment: Shipment; request: ShipmentRequest };

export class StubFulfillmentProvider implements FulfillmentPort {
  readonly name = "stub";
  readonly shipments = new Map<string, Stored>();
  private byReference = new Map<string, string>();
  private n = 0;
  /** Makes the next createShipment fail, as a provider that is down or refuses the order does. */
  failNext: FulfillmentPortError | null = null;
  /** Every createShipment call that reached the provider, repeats included. */
  calls = 0;

  async createShipment(request: ShipmentRequest): Promise<Shipment> {
    this.calls++;
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    const existing = this.byReference.get(request.reference);
    if (existing) return this.shipments.get(existing)!.shipment;
    if (!request.lines.length || request.lines.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1)) throw new FulfillmentPortError("rejected", "a shipment needs lines with a quantity of at least 1");
    const ref = `stub_ship_${++this.n}`;
    const shipment: Shipment = { ref, status: "open", shipmentStatus: "label_purchased", tracking: { company: "Stub Post", number: `STUB${String(this.n).padStart(6, "0")}`, url: `https://track.stub.test/STUB${String(this.n).padStart(6, "0")}` } };
    this.shipments.set(ref, { shipment, request });
    this.byReference.set(request.reference, ref);
    return shipment;
  }

  async getShipment(ref: string): Promise<Shipment | null> {
    return this.shipments.get(ref)?.shipment ?? null;
  }

  async cancelShipment(ref: string): Promise<Shipment> {
    const stored = this.shipments.get(ref);
    if (!stored) throw new FulfillmentPortError("not_found", `the provider has no shipment ${ref}`);
    const { shipment } = stored;
    if (shipment.status === "cancelled") return shipment;
    if (shipment.status === "success") throw new FulfillmentPortError("shipped", `shipment ${ref} has already left`);
    stored.shipment = { ...shipment, status: "cancelled", shipmentStatus: null };
    return stored.shipment;
  }

  /** The warehouse ships it: the shipment becomes `success` and is in transit. Returns the new state. */
  advance(ref: string, shipmentStatus: Shipment["shipmentStatus"] = "in_transit"): Shipment {
    const stored = this.shipments.get(ref);
    if (!stored) throw new Error(`no shipment ${ref}`);
    stored.shipment = { ...stored.shipment, status: "success", shipmentStatus };
    return stored.shipment;
  }
}
