// The contract every fulfilment adapter must meet. An adapter's own test file calls `fulfillmentContract` with a way to make a fresh adapter
// (and, for adapters that can, a way to move a shipment on as the warehouse would); the stub's test is src/fulfillment/stub.test.ts.
// The tests are registered with node:test inside the function, so a new adapter only has to call it.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mailingAddress } from "../orders/address.ts";
import { FulfillmentPortError } from "./port.ts";
import type { FulfillmentPort, ShipmentRequest } from "./port.ts";

const request = (reference: string, extra: Partial<ShipmentRequest> = {}): ShipmentRequest => ({
  reference, orderNumber: 1001, shipTo: mailingAddress({ name: "Ada", address1: "1 Main St", city: "Toronto", countryCode: "CA" }),
  lines: [{ sku: "TEE-S", title: "Tee", variantTitle: "Small", quantity: 2 }], ...extra,
});

export function fulfillmentContract(label: string, make: () => FulfillmentPort, ship?: (port: FulfillmentPort, ref: string) => void) {
  describe(`fulfilment port contract: ${label}`, () => {
    test("names itself, and never `manual`", () => {
      const port = make();
      assert.match(port.name, /^[a-z][a-z0-9_]*$/);
      assert.notEqual(port.name, "manual");
    });

    test("a shipment is accepted with a provider reference, a state and tracking fields", async () => {
      const port = make();
      const shipment = await port.createShipment(request("ref-1"));
      assert.ok(shipment.ref);
      assert.ok(["pending", "open", "success"].includes(shipment.status));
      assert.deepEqual(Object.keys(shipment.tracking).sort(), ["company", "number", "url"]);
    });

    test("creating twice with one reference is one shipment", async () => {
      const port = make();
      const a = await port.createShipment(request("ref-2"));
      const b = await port.createShipment(request("ref-2"));
      assert.equal(b.ref, a.ref);
      const other = await port.createShipment(request("ref-3"));
      assert.notEqual(other.ref, a.ref);
    });

    test("a shipment without lines is refused", async () => {
      const port = make();
      await assert.rejects(port.createShipment(request("ref-4", { lines: [] })), (e: unknown) => e instanceof FulfillmentPortError && e.code === "rejected");
    });

    test("getShipment reads what was created, and null for a stranger", async () => {
      const port = make();
      const created = await port.createShipment(request("ref-5"));
      assert.deepEqual(await port.getShipment(created.ref), created);
      assert.equal(await port.getShipment("nope"), null);
    });

    test("a shipment that has not left can be cancelled, twice", async () => {
      const port = make();
      const created = await port.createShipment(request("ref-6"));
      if (created.status === "success") return; // an adapter that ships at once has nothing to cancel
      const cancelled = await port.cancelShipment(created.ref);
      assert.equal(cancelled.status, "cancelled");
      assert.equal((await port.cancelShipment(created.ref)).status, "cancelled");
    });

    test("cancelling a shipment the provider never saw is not_found", async () => {
      await assert.rejects(make().cancelShipment("nope"), (e: unknown) => e instanceof FulfillmentPortError && e.code === "not_found");
    });

    if (ship) {
      test("a shipment that has left cannot be cancelled", async () => {
        const port = make();
        const created = await port.createShipment(request("ref-7"));
        ship(port, created.ref);
        assert.equal((await port.getShipment(created.ref))?.status, "success");
        await assert.rejects(port.cancelShipment(created.ref), (e: unknown) => e instanceof FulfillmentPortError && e.code === "shipped");
      });
    }
  });
}
