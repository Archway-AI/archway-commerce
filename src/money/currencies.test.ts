import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { stripeMinimumMinor } from "../checkout/minimum.ts";
import { CHECKOUT_CURRENCIES, CURRENCIES, currency, CurrencyError, storedExponent } from "./currencies.ts";

const fixture = <T>(name: string): T => JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8"));
const iso = fixture<{ published: string; minorUnits: Record<string, string[]> }>("iso4217-20261208.json");
const stripe = fixture<{ fetched: string; zeroDecimal: string[]; twoDecimalWholeUnitsOnly: string[]; zeroDecimalPayoutsOnly: string[]; presentment: string[] }>("stripe-currencies-20261208.json");

describe("the currency table", () => {
  test("holds every ISO 4217 currency with 0 or 2 decimals at its ISO exponent, and no other code", () => {
    assert.equal(iso.published, "2026-09-17");
    const expected = new Map([...iso.minorUnits["0"].map((c) => [c, 0] as const), ...iso.minorUnits["2"].map((c) => [c, 2] as const)]);
    assert.deepEqual(new Map([...CURRENCIES].map(([c, row]) => [c, row.exponent])), expected);
    for (const code of [...iso.minorUnits["3"], ...iso.minorUnits["4"], ...iso.minorUnits["N.A."]]) assert.throws(() => currency(code), CurrencyError, code);
  });

  test("Stripe's exponent matches the copy of Stripe's currency page of 8 Dec 2026", () => {
    assert.equal(stripe.fetched, "2026-12-08");
    for (const row of CURRENCIES.values()) {
      const expected = !stripe.presentment.includes(row.code) ? null
        : stripe.zeroDecimal.includes(row.code) && !stripe.twoDecimalWholeUnitsOnly.includes(row.code) ? 0 : 2;
      assert.equal(row.stripeExponent, expected, row.code);
    }
    // The three the review named: ISK and UGX have no minor unit but are two-decimal at Stripe; MGA has two decimals but is whole at Stripe.
    assert.deepEqual(["ISK", "UGX", "MGA"].map((c) => [currency(c).exponent, currency(c).stripeExponent]), [[0, 2], [0, 2], [2, 0]]);
  });

  test("every currency the checkout takes has the same exponent at Stripe, so its minor units are its Stripe amount", () => {
    for (const code of CHECKOUT_CURRENCIES) assert.equal(currency(code).stripeExponent, currency(code).exponent, code);
  });

  test("every currency the checkout takes is a Stripe presentment currency, outside Stripe's special cases, with a minimum charge", () => {
    for (const code of CHECKOUT_CURRENCIES) {
      assert.ok(stripe.presentment.includes(code), `${code} is a presentment currency`);
      assert.ok(![...stripe.zeroDecimal, ...stripe.twoDecimalWholeUnitsOnly, ...stripe.zeroDecimalPayoutsOnly].includes(code), `${code} is a plain two-decimal currency at Stripe`);
      assert.notEqual(stripeMinimumMinor(code), null, `${code} has a minimum in Stripe's table`);
    }
    // The single-currency local methods: Pix in reais, BLIK and Przelewy24 in zloty, TWINT in francs, Swish and MobilePay in Nordic crowns.
    assert.deepEqual(["BRL", "PLN", "CHF", "SEK", "NOK", "DKK"].map((code) => stripeMinimumMinor(code)), [50n, 200n, 50n, 300n, 300n, 250n]);
  });

  test("currency() reads either case and refuses a code it does not hold; storedExponent reads such a code at two decimals as before", () => {
    assert.equal(currency("jpy").code, "JPY");
    assert.throws(() => currency("XYZ"), CurrencyError);
    assert.deepEqual(["USD", "JPY", "isk", "KWD", "XYZ"].map(storedExponent), [2, 0, 0, 2, 2]);
  });
});
