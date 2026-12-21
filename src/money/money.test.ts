import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { adyenCurrency, CURRENCIES, CurrencyError } from "./currencies.ts";
import {
  adyenDecimalMinor, fromAdyenAmount, fromMinor, fromStripeAmount, toAdyenAmount, maxMinor, minorAsNumber, minMinor, numberAsMinor, money, multiplyMinor, positiveMinor, shareMinor, shareMinorRounded, subtractMinor, toMinor, toStripeAmount,
} from "./money.ts";
import { forAll } from "./test-support.ts";

const codes = [...CURRENCIES.keys()];
const stripeCodes = [...CURRENCIES.values()].filter((c) => c.stripeExponent !== null).map((c) => c.code);

describe("Money", () => {
  test("is integer minor units with a currency the table holds", () => {
    assert.deepEqual(money(1250n, "usd"), { minor: 1250n, currency: "USD" });
    assert.throws(() => money(1250n, "KWD"), CurrencyError);
  });

  test("toMinor and fromMinor convert decimal text exactly, at the currency's exponent", () => {
    assert.equal(toMinor("12.50", "USD"), 1250n);
    assert.equal(toMinor("12.5", "USD"), 1250n);
    assert.equal(toMinor("-0.05", "EUR"), -5n);
    assert.equal(toMinor("500", "JPY"), 500n);
    assert.equal(fromMinor(1250n, "USD"), "12.50");
    assert.equal(fromMinor(5n, "USD"), "0.05");
    assert.equal(fromMinor(-5n, "USD"), "-0.05");
    assert.equal(fromMinor(500n, "JPY"), "500");
  });

  test("toMinor refuses more decimals than the currency has, text that is not a decimal, and a code the table does not hold", () => {
    assert.throws(() => toMinor("1.234", "USD"), CurrencyError);
    assert.throws(() => toMinor("5.5", "JPY"), CurrencyError);
    assert.throws(() => toMinor("1e3", "USD"), CurrencyError);
    assert.throws(() => toMinor("1.000", "KWD"), CurrencyError);
  });

  test("fromMinor then toMinor gives back the minor units, in every currency", () => {
    forAll((r) => {
      const code = r.pick(codes);
      const minor = r.chance(0.5) ? r.size(18) : -r.size(18);
      assert.equal(toMinor(fromMinor(minor, code), code), minor, `${minor} ${code}`);
    });
  });

  test("Stripe amounts: ISK and UGX are sent with two zero decimals, MGA as whole ariary, the rest as their minor units", () => {
    assert.equal(toStripeAmount(1099n, "USD"), 1099);
    assert.equal(toStripeAmount(500n, "JPY"), 500);
    assert.equal(toStripeAmount(5n, "ISK"), 500);
    assert.equal(toStripeAmount(5n, "UGX"), 500);
    assert.equal(toStripeAmount(500n, "MGA"), 5);
    assert.equal(fromStripeAmount(500, "ISK"), 5n);
    assert.equal(fromStripeAmount(5, "MGA"), 500n);
    assert.equal(fromStripeAmount(1099, "usd"), 1099n);
  });

  test("Stripe amounts refuse what Stripe cannot take exactly, and currencies Stripe takes no amount in", () => {
    assert.throws(() => toStripeAmount(550n, "MGA"), CurrencyError, "5.50 MGA is not whole ariary");
    assert.throws(() => fromStripeAmount(550, "ISK"), CurrencyError, "5.5 krónur");
    assert.throws(() => fromStripeAmount(10.5, "USD"), CurrencyError);
    assert.throws(() => toStripeAmount(1n, "UYI"), CurrencyError);
    assert.throws(() => toStripeAmount(1n, "KWD"), CurrencyError);
    assert.throws(() => toStripeAmount(2n ** 60n, "USD"), CurrencyError);
  });

  test("a Stripe amount back from toStripeAmount gives the same minor units, in every currency Stripe takes", () => {
    forAll((r) => {
      const code = r.pick(stripeCodes);
      const step = code === "MGA" ? 100n : 1n;
      const minor = r.size(12) * step;
      assert.equal(fromStripeAmount(toStripeAmount(minor, code), code), minor, `${minor} ${code}`);
    });
  });
  test("subtractMinor, minMinor, maxMinor, positiveMinor and multiplyMinor are exact bigint arithmetic", () => {
    assert.equal(subtractMinor(1000n), 1000n);
    assert.equal(subtractMinor(1000n, 300n, 800n), -100n);
    assert.equal(minMinor(-5n, 3n), -5n);
    assert.equal(maxMinor(-5n, 3n), 3n);
    assert.equal(positiveMinor(-1n), 0n);
    assert.equal(positiveMinor(7n), 7n);
    assert.equal(multiplyMinor(1099n, 3n), 3297n);
    assert.equal(multiplyMinor(2n ** 60n, 4n), 2n ** 62n, "no float on the way");
    assert.equal(minorAsNumber(-1250n), -1250);
    assert.equal(minorAsNumber("1099"), 1099);
    assert.equal(numberAsMinor(-1250), -1250n);
    assert.throws(() => numberAsMinor(12.5), RangeError);
  });

  test("shareMinor truncates toward zero; shareMinorRounded rounds half up for amounts of 0 or more", () => {
    assert.equal(shareMinor(100n, 1n, 3n), 33n);
    assert.equal(shareMinor(-100n, 1n, 3n), -33n);
    assert.equal(shareMinorRounded(100n, 1n, 3n), 33n);
    assert.equal(shareMinorRounded(100n, 2n, 3n), 67n);
    assert.equal(shareMinorRounded(5n, 1n, 2n), 3n, "a half goes up");
    assert.equal(shareMinorRounded(5n, 1n, 3n), 2n);
    forAll((r) => {
      const [minor, part, whole] = [r.size(12), r.size(6), r.size(6) + 1n];
      assert.equal(shareMinorRounded(minor, part, whole), (minor * part + whole / 2n) / whole);
    });
  });

  describe("Adyen amounts", () => {
    const iso = JSON.parse(readFileSync(new URL("fixtures/iso4217-20261208.json", import.meta.url), "utf8")) as { minorUnits: Record<string, string[]> };

    test("0-decimal JPY, 2-decimal USD and EUR, and 3-decimal BHD and KWD go to Adyen as ISO minor units, both ways", () => {
      assert.deepEqual(toAdyenAmount(500n, "JPY"), { value: 500, currency: "JPY" });
      assert.deepEqual(toAdyenAmount(1099n, "usd"), { value: 1099, currency: "USD" });
      assert.deepEqual(toAdyenAmount(1n, "EUR"), { value: 1, currency: "EUR" });
      assert.deepEqual(toAdyenAmount(12345n, "BHD"), { value: 12345, currency: "BHD" }, "12.345 BHD");
      assert.deepEqual(toAdyenAmount(1000n, "KWD"), { value: 1000, currency: "KWD" }, "1.000 KWD");
      assert.equal(fromAdyenAmount(500, "JPY"), 500n);
      assert.equal(fromAdyenAmount(1099, "USD"), 1099n);
      assert.equal(fromAdyenAmount(12345n, "BHD"), 12345n);
      assert.equal(fromAdyenAmount(0, "KWD"), 0n);
    });

    test("the four codes where Adyen's table leads over ISO: CLP and ISK take two zero decimals, CVE and IDR take whole units", () => {
      assert.deepEqual(toAdyenAmount(5n, "ISK"), { value: 500, currency: "ISK" });
      assert.deepEqual(toAdyenAmount(990n, "CLP"), { value: 99000, currency: "CLP" });
      assert.deepEqual(toAdyenAmount(1500n, "CVE"), { value: 15, currency: "CVE" });
      assert.deepEqual(toAdyenAmount(1000000n, "IDR"), { value: 10000, currency: "IDR" });
      assert.equal(fromAdyenAmount(500, "ISK"), 5n);
      assert.equal(fromAdyenAmount(15, "CVE"), 1500n);
      assert.throws(() => fromAdyenAmount(550, "ISK"), CurrencyError, "5.5 krónur is not whole minor units");
      assert.throws(() => toAdyenAmount(1550n, "CVE"), CurrencyError, "15.50 CVE is not whole escudos at Adyen");
    });

    test("refuses unknown currencies, floats, unsafe integers and non-bigint minor units", () => {
      for (const code of ["XYZ", "XAU", "CLF", "XDR", ""]) assert.throws(() => toAdyenAmount(1n, code), CurrencyError, code);
      assert.throws(() => fromAdyenAmount(10.5, "USD"), CurrencyError);
      assert.throws(() => fromAdyenAmount(Number.NaN, "USD"), CurrencyError);
      assert.throws(() => fromAdyenAmount(Number.MAX_SAFE_INTEGER + 1, "USD"), CurrencyError);
      assert.throws(() => fromAdyenAmount(2n ** 53n, "USD"), CurrencyError);
      assert.throws(() => toAdyenAmount(2n ** 53n, "USD"), CurrencyError);
      assert.throws(() => toAdyenAmount(BigInt(Number.MAX_SAFE_INTEGER), "ISK"), CurrencyError, "x100 overflows the safe range");
      assert.equal(toAdyenAmount(BigInt(Number.MAX_SAFE_INTEGER), "USD").value, Number.MAX_SAFE_INTEGER);
      assert.throws(() => toAdyenAmount(10 as unknown as bigint, "USD"), CurrencyError);
    });

    test("every three-decimal ISO currency, and only those, reads at exponent 3; Commerce Money still refuses them", () => {
      for (const code of iso.minorUnits["3"]) assert.equal(adyenCurrency(code).exponent, 3, code);
      for (const code of [...iso.minorUnits["4"], ...iso.minorUnits["N.A."]]) assert.throws(() => adyenCurrency(code), CurrencyError, code);
      assert.throws(() => money(1n, "KWD"), CurrencyError);
    });

    test("round trip at every currency Adyen reads, and report decimals parse exactly at the ISO exponent", () => {
      const all = [...codes, ...iso.minorUnits["3"]];
      forAll((r) => {
        const code = r.pick(all);
        const { exponent, adyenExponent } = adyenCurrency(code);
        const unit = adyenExponent < exponent ? 100n : 1n;
        const minor = multiplyMinor(r.size(10), unit);
        assert.equal(fromAdyenAmount(toAdyenAmount(minor, code).value, code), minor, `${minor} ${code}`);
      });
      assert.equal(adyenDecimalMinor("100.00", "EUR"), 10000n);
      assert.equal(adyenDecimalMinor("-3.5", "USD"), -350n);
      assert.equal(adyenDecimalMinor("1.234", "KWD"), 1234n);
      assert.throws(() => adyenDecimalMinor("1.234", "USD"), CurrencyError);
      assert.throws(() => adyenDecimalMinor("1,000.00", "USD"), CurrencyError);
    });
  });
});
