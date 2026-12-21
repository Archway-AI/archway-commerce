// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SnapshotLine } from "../checkout/start.ts";
import { trialSignup } from "./checkout.ts";

const trial: SnapshotLine = {
  lineId: "plan", productTitle: "Plan", productId: "plan", variantTitle: "", variantId: "plan", sku: null,
  unitMinor: "1000", quantity: 1, requiresShipping: true, discountMinor: "0", allocations: [], attributes: [], taxMinor: "130",
  sellingPlan: { id: "weekly", name: "Weekly", groupName: "Plans", billingInterval: "WEEK", billingIntervalCount: 1,
    deliveryInterval: "WEEK", deliveryIntervalCount: 1, trialDays: 14 },
};
const once: SnapshotLine = { ...trial, lineId: "once", sellingPlan: undefined, unitMinor: "2000", taxMinor: "260" };

test("a zero-tax trial signup drops only the trial's deferred tax", () => {
  const signup = trialSignup([trial], 500n, true, null, { total: 0n, shipping: 0n });
  assert.deepEqual(signup?.lines.map(l => [l.discountMinor, l.taxMinor]), [["1000", "0"]]);
  assert.equal(trial.taxMinor, "130", "the checkout snapshot is unchanged");
});

test("a mixed signup keeps the one-time tax, including tax on shipping billed now", () => {
  for (const shipping of [0n, 65n]) {
    const signup = trialSignup([{ ...trial, requiresShipping: !shipping }, once], 500n, !shipping, null,
      { total: shipping ? 325n : 260n, shipping });
    assert.deepEqual(signup?.lines.map(l => l.taxMinor), ["0", "260"]);
  }
});

test("absent, inconsistent or fully charged session tax leaves every provider amount intact", () => {
  for (const tax of [undefined, { total: 0n, shipping: 0n }, { total: 300n, shipping: 0n }, { total: 390n, shipping: 0n }]) {
    const signup = trialSignup([trial, once], 500n, true, null, tax);
    assert.deepEqual(signup?.lines.map(l => l.taxMinor), ["130", "260"]);
  }
  const incomplete = trialSignup([trial, { ...once, taxMinor: undefined }], 500n, true, null, { total: 0n, shipping: 0n });
  assert.deepEqual(incomplete?.lines.map(l => l.taxMinor), ["130", undefined]);
  const plain = { ...trial, sellingPlan: { ...trial.sellingPlan!, trialDays: 0 } };
  assert.equal(trialSignup([plain], 500n, true, null, { total: 0n, shipping: 0n }), null);
});
