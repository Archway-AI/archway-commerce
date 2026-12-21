import assert from "node:assert/strict";
import test from "node:test";
import { acceptanceRateBps, effectiveFeeBps } from "./acceptance.ts";

test("acceptance rates round to the nearest basis point and distinguish no attempts from all declines", () => {
  assert.equal(acceptanceRateBps(2, 3), 6667);
  assert.equal(acceptanceRateBps(0, 3), 0);
  assert.equal(acceptanceRateBps(0, 0), null);
  assert.equal(acceptanceRateBps(4, 3), null);
});

test("fee rates retain signed adjustments and exact integer rounding above the JS safe range", () => {
  assert.equal(effectiveFeeBps(0n, 0n), null);
  assert.equal(effectiveFeeBps(-29n, 1000n), -290);
  assert.equal(effectiveFeeBps(1n, 20_000n), 1);
  assert.equal(effectiveFeeBps(1_000_000_000_000_000n, 20_000_000_000_000_000_001n), 0);
});
