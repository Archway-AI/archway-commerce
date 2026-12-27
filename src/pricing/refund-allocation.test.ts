import assert from "node:assert/strict";
import { test } from "node:test";
import { allocateRefund, PricingError, type RefundRequest } from "./engine.ts";

const split: RefundRequest = {
  amountMinor: 80n, preferredMinor: 80n,
  payments: [
    { paymentIntent: "pi_new", own: false, roomMinor: 90n, edits: [["album", "30"], ["framing", "60"]] },
    { paymentIntent: "pi_old", own: false, roomMinor: 50n, edits: [["album", "50"]] },
    { paymentIntent: "pi_checkout", own: true, roomMinor: 100n, edits: [] },
  ],
  credits: [
    { id: "front", sourceEditId: "album", amountMinor: "18", taxMinor: "2" },
    { id: "back", sourceEditId: "album", amountMinor: "57", taxMinor: "3" },
  ],
  prior: [],
};

test("two credits for one edit cannot reuse a payment's share, including tax", () => {
  assert.deepEqual(allocateRefund(split), {
    legs: [{ index: 0, amountMinor: 30n }, { index: 1, amountMinor: 50n }], restMinor: 0n,
  });
});

test("prior reversals consume both the source share and credit, with one leg per payment", () => {
  const prior = [{ paymentIntent: "pi_new", sourceEditId: "album", creditId: "front", amountMinor: "20" }];
  assert.deepEqual(allocateRefund({ ...split, prior, amountMinor: 60n }), {
    legs: [{ index: 0, amountMinor: 10n }, { index: 1, amountMinor: 50n }], restMinor: 0n,
  });
  const credits = [split.credits[0], { id: "shirt", sourceEditId: null, amountMinor: "50", taxMinor: "0" }];
  assert.deepEqual(allocateRefund({ ...split, prior, credits }), {
    legs: [{ index: 2, amountMinor: 50n }, { index: 0, amountMinor: 30n }], restMinor: 0n,
  });
});

test("a frozen payment has no capacity and unallocated minor units never disappear", () => {
  const payments = split.payments.map((p, i) => i === 0 ? { ...p, roomMinor: 0n } : p);
  assert.deepEqual(allocateRefund({ ...split, payments, amountMinor: 9_007_199_254_740_993n }), {
    legs: [{ index: 1, amountMinor: 50n }, { index: 2, amountMinor: 100n }], restMinor: 9_007_199_254_740_843n,
  });
});

test("compact refund requests preserve unknown fields for the engine to reject", () => {
  for (const patch of [
    { extraMinor: "1" },
    { payments: [{ ...split.payments[0], extraMinor: "1" }] },
    { credits: [{ ...split.credits[0], extraMinor: "1" }] },
    { prior: [{ creditId: "front", amountMinor: "1", extraMinor: "1" }] },
  ]) {
    assert.throws(() => allocateRefund({ ...split, ...patch }), { name: "PricingError", code: "INVALID_REQUEST" });
  }
});

test("ambiguous or invalid payment data fails closed before any allocation", () => {
  for (const patch of [
    { payments: [...split.payments, split.payments[0]] },
    { amountMinor: -1n },
    { credits: [...split.credits, split.credits[0]] },
    { credits: [{ ...split.credits[0], amountMinor: "9223372036854775807" }] },
    { payments: [{ ...split.payments[0], roomMinor: -1n }] },
  ]) {
    assert.throws(() => allocateRefund({ ...split, ...patch }), PricingError);
  }
});
