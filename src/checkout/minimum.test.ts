import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { giftShareFor, stripeMinimumMinor } from "./minimum.ts";

describe("Stripe's minimum charge", () => {
  test("is in minor units of the currency", () => {
    assert.deepEqual(["CAD", "USD", "GBP", "JPY", "HUF", "cad"].map((c) => stripeMinimumMinor(c)), [50n, 50n, 30n, 50n, 17500n, 50n]);
    assert.equal(stripeMinimumMinor("XYZ"), null);
  });

  test("on an account that settles in another currency the settlement currency's minimum applies after conversion, with a margin", () => {
    // Stripe: "$0.50 CAD converts to approximately $0.35 USD" is refused on a USD account. 0.50 USD is about CAD 0.71, so 0.86 with the margin.
    assert.equal(stripeMinimumMinor("CAD", "USD"), 86n);
    assert.equal(stripeMinimumMinor("CAD", "CAD"), 50n);
    assert.equal(stripeMinimumMinor("CAD", undefined), 50n);
    assert.ok(stripeMinimumMinor("EUR", "USD")! >= 50n && stripeMinimumMinor("GBP", "USD")! >= 30n);
    assert.equal(giftShareFor(1500n, 1475n, "CAD", "USD"), 1414n, "leaves 0.86, not 0.25");
    assert.equal(giftShareFor(1500n, 1400n, "CAD", "USD"), 1400n, "1.00 is chargeable");
  });

  test("MXN follows the settlement currency too: MXN 10.00 is below the USD and EUR minimums, so it rises as AUD and CAD do", () => {
    // MXN 10.00 is about USD 0.50 at 20 pesos to the dollar: under USD or EUR settlement it is raised with the margin; under GBP, CAD or AUD the
    // converted minimum is below MXN 10.00, which stays.
    assert.equal(stripeMinimumMinor("MXN"), 1000n);
    assert.equal(stripeMinimumMinor("MXN", "MXN"), 1000n);
    assert.equal(stripeMinimumMinor("MXN", "USD"), 1200n, "USD 0.50 = MXN 10.00, and the 20 percent margin");
    assert.equal(stripeMinimumMinor("MXN", "EUR"), 1260n, "EUR 0.50 = MXN 10.50, and the margin");
    // On an account that settles in MXN, a charge in another currency is held to MXN 10.00 converted: CAD 0.50 (about MXN 7) would be refused.
    assert.deepEqual([stripeMinimumMinor("CAD", "MXN"), stripeMinimumMinor("USD", "MXN")], [86n, 60n]);
    assert.deepEqual(["GBP", "CAD", "AUD"].map((s) => stripeMinimumMinor("MXN", s)), [1000n, 1000n, 1000n]);
  });

  test("the other currencies' minimums are as they were, for every settlement currency among them", () => {
    const C = ["USD", "CAD", "EUR", "GBP", "AUD"];
    const before: Record<string, number[]> = {
      USD: [50, 50, 63, 50, 50], CAD: [86, 50, 91, 65, 54], EUR: [58, 50, 50, 50, 50], GBP: [48, 34, 51, 30, 30], AUD: [97, 68, 102, 73, 50],
    };
    for (const c of C) assert.deepEqual(C.map((s) => stripeMinimumMinor(c, s)), before[c].map(BigInt), c);
  });

  test("gift cards leave nothing, or at least the minimum", () => {
    // 1500 order, CAD: the card pays what it can unless that leaves 1 to 49.
    assert.equal(giftShareFor(1500n, 1500n, "CAD"), 1500n, "pays it all");
    assert.equal(giftShareFor(1500n, 1450n, "CAD"), 1450n, "leaves exactly the minimum");
    assert.equal(giftShareFor(1500n, 1475n, "CAD"), 1450n, "would leave 25: pays 1450 so 50 is due");
    assert.equal(giftShareFor(1500n, 1499n, "CAD"), 1450n);
    assert.equal(giftShareFor(1500n, 500n, "CAD"), 500n);
    assert.equal(giftShareFor(60n, 20n, "CAD"), 10n, "40 due is below 50: the card can pay only 10");
  });

  test("an order too small to leave the minimum cannot take gift cards", () => {
    assert.equal(giftShareFor(60n, 30n, "CAD"), 10n);
    assert.equal(giftShareFor(50n, 30n, "CAD"), null);
    assert.equal(giftShareFor(40n, 40n, "CAD"), 40n, "paid in full by cards, nothing to charge");
    assert.equal(giftShareFor(40n, 10n, "CAD"), null);
    assert.equal(giftShareFor(100n, 99n, "XYZ"), 99n, "no known minimum: left as it was");
  });
});
