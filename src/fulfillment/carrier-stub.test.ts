import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CarrierPortError } from "./carrier-port.ts";
import { carrierContract } from "./carrier-contract.ts";
import { StubCarrierTracking } from "./carrier-stub.ts";

carrierContract("stub", (number, events) => {
  const stub = new StubCarrierTracking("ups");
  stub.script(number, events);
  return stub;
});

describe("the stub carrier", () => {
  test("a failure is raised once, then the carrier answers again", async () => {
    const stub = new StubCarrierTracking();
    stub.failNext = new CarrierPortError("unavailable", "down");
    await assert.rejects(stub.track("X"), (e: unknown) => e instanceof CarrierPortError && e.code === "unavailable");
    assert.deepEqual(await stub.track("X"), []);
    assert.equal(stub.calls, 2);
  });
});
