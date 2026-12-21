import assert from "node:assert/strict";
import { test } from "node:test";
import { fulfillmentContract } from "./contract.ts";
import { FulfillmentPortError } from "./port.ts";
import { StubFulfillmentProvider } from "./stub.ts";

fulfillmentContract("stub", () => new StubFulfillmentProvider(), (port, ref) => (port as StubFulfillmentProvider).advance(ref));

test("the stub can be told to fail once, and then works", async () => {
  const stub = new StubFulfillmentProvider();
  stub.failNext = new FulfillmentPortError("unavailable", "down");
  const req = { reference: "r", orderNumber: 1, shipTo: null, lines: [{ sku: null, title: "T", variantTitle: "V", quantity: 1 }] };
  await assert.rejects(stub.createShipment(req), /down/);
  assert.equal((await stub.createShipment(req)).status, "open");
  assert.equal(stub.calls, 2);
});
