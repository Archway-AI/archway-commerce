// The contract every carrier tracking adapter must meet. An adapter's test file calls `carrierContract` with a way to make an adapter that knows
// the given events (the stub scripts them; a real adapter's test replays recorded responses). The tests register with node:test inside the function.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SHIPMENT_STATUSES } from "./service.ts";
import type { CarrierEvent, CarrierTrackingPort } from "./carrier-port.ts";

const at = (h: number) => new Date(Date.UTC(2026, 11, 1, h));
export const SAMPLE_EVENTS: CarrierEvent[] = [
  { externalId: "e3", status: "out_for_delivery", happenedAt: at(9), city: "Toronto", country: "CA" },
  { externalId: "e1", status: "carrier_picked_up", happenedAt: at(1), message: "Picked up" },
  { externalId: "e2", status: "in_transit", happenedAt: at(5), estimatedDeliveryAt: at(30) },
];

export function carrierContract(label: string, make: (number: string, events: CarrierEvent[]) => CarrierTrackingPort) {
  describe(`carrier tracking port contract: ${label}`, () => {
    test("names its carrier in lower case", () => {
      assert.match(make("N1", []).carrier, /^[a-z][a-z0-9_]*$/);
    });
    test("events come back oldest first, each with an id, a known status and a time", async () => {
      const events = await make("N1", SAMPLE_EVENTS).track("N1");
      assert.deepEqual(events.map((e) => e.externalId), ["e1", "e2", "e3"]);
      for (const e of events) {
        assert.ok(e.externalId);
        assert.ok(SHIPMENT_STATUSES.includes(e.status), e.status);
        assert.ok(e.happenedAt instanceof Date && !Number.isNaN(e.happenedAt.getTime()));
      }
    });
    test("asking twice gives the same ids, so the caller can record each event once", async () => {
      const port = make("N1", SAMPLE_EVENTS);
      assert.deepEqual((await port.track("N1")).map((e) => e.externalId), (await port.track("N1")).map((e) => e.externalId));
    });
    test("`since` leaves out what happened before it", async () => {
      const events = await make("N1", SAMPLE_EVENTS).track("N1", { since: at(5) });
      assert.deepEqual(events.map((e) => e.externalId), ["e3"]);
    });
    test("a number the carrier does not know has no events, not an error", async () => {
      assert.deepEqual(await make("N1", SAMPLE_EVENTS).track("UNKNOWN"), []);
    });
    test("the number is read without spaces and in upper case", async () => {
      assert.equal((await make("AB12", SAMPLE_EVENTS).track("ab 12")).length, 3);
    });
  });
}
