// The contract every shipping rate adapter must meet. An adapter's test file calls `rateContract` with a way to make an adapter whose provider
// answers with the given rates (a real adapter's test points it at a local mock of the provider's API) and that can count the requests it sent
// and make the provider stop answering. The tests register with node:test inside the function.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mailingAddress } from "../orders/address.ts";
import type { MailingAddress } from "../orders/address.ts";
import { quoteRatesWithFallback, ShippingRatePortError } from "./rate-port.ts";
import type { RateQuote, RateRequest, ShippingRatePort } from "./rate-port.ts";

/** A rate the mock provider offers, with its amount as the provider writes it. */
export type ScriptedRate = { carrierCode: string; serviceCode: string; amount: string; currency: string; estimatedDays?: number | null };
export type RateHarness = {
  port: ShippingRatePort;
  /** How many requests reached the provider. */
  calls: () => number;
  /** From now on the provider takes requests and never answers. */
  stall: () => void;
};

export const RATE_ORIGIN = mailingAddress({ name: "Archway Shop", address1: "500 King St W", city: "Toronto", provinceCode: "ON", zip: "M5V 1L9", countryCode: "CA", phone: "4165550100" }) as MailingAddress;
export const RATE_DESTINATION = mailingAddress({ name: "Ada Lovelace", address1: "1 Main St", city: "Buffalo", provinceCode: "NY", zip: "14201", countryCode: "US", phone: "7165550100" }) as MailingAddress;
export const rateRequest = (extra: Partial<RateRequest> = {}): RateRequest => ({
  origin: RATE_ORIGIN, destination: RATE_DESTINATION, parcels: [{ weightGrams: 750, lengthMm: 300, widthMm: 200, heightMm: 100 }], currency: "USD", ...extra,
});

const THREE = (currency = "USD"): ScriptedRate[] => [
  { carrierCode: "ups", serviceCode: "ups_ground", amount: "12.50", currency, estimatedDays: 5 },
  { carrierCode: "usps", serviceCode: "usps_priority_mail", amount: "7.58", currency, estimatedDays: 2 },
  { carrierCode: "fedex", serviceCode: "fedex_2day", amount: "31.07", currency, estimatedDays: 2 },
];
const FLAT: RateQuote[] = [{
  provider: "flat", rateId: "flat-standard", carrierCode: "flat", carrierName: "Standard", serviceCode: "standard", serviceName: "Standard shipping",
  amountMinor: 999, currency: "USD", estimatedDays: null, deliveryDate: null, guaranteed: false,
}];
const isCode = (...codes: string[]) => (e: unknown) => e instanceof ShippingRatePortError && codes.includes(e.code);

export function rateContract(label: string, make: (rates: ScriptedRate[]) => RateHarness | Promise<RateHarness>) {
  describe(`shipping rate port contract: ${label}`, () => {
    test("names its provider in lower case", async () => {
      assert.match((await make([])).port.provider, /^[a-z][a-z0-9_]*$/);
    });

    test("quotes come back normalized, cheapest first, in whole minor units", async () => {
      const { port } = await make(THREE());
      const quotes = await port.quoteRates(rateRequest());
      assert.deepEqual(quotes.map((q) => q.amountMinor), [758, 1250, 3107]);
      assert.deepEqual(quotes.map((q) => q.carrierCode), ["usps", "ups", "fedex"]);
      for (const q of quotes) {
        assert.equal(q.provider, port.provider);
        assert.ok(Number.isSafeInteger(q.amountMinor) && q.amountMinor >= 0, String(q.amountMinor));
        assert.match(q.currency, /^[A-Z]{3}$/);
        for (const field of [q.rateId, q.carrierCode, q.serviceCode, q.carrierName, q.serviceName]) assert.ok(typeof field === "string" && field.trim().length > 0);
        assert.ok(q.estimatedDays === null || (Number.isInteger(q.estimatedDays) && q.estimatedDays >= 0));
        assert.ok(q.deliveryDate === null || !Number.isNaN(Date.parse(q.deliveryDate)));
        assert.equal(typeof q.guaranteed, "boolean");
      }
      assert.equal(new Set(quotes.map((q) => q.rateId)).size, 3);
    });

    test("decimal amounts become minor units exactly, in each currency's own decimals", async () => {
      for (const [amount, currency, minor] of [["19.99", "USD", 1999], ["0.29", "USD", 29], ["1000", "JPY", 1000], ["4.10", "CAD", 410]] as const) {
        const { port } = await make([{ carrierCode: "usps", serviceCode: "usps_priority_mail", amount, currency }]);
        const quotes = await port.quoteRates(rateRequest({ currency }));
        assert.deepEqual(quotes.map((q) => [q.amountMinor, q.currency]), [[minor, currency]], `${amount} ${currency}`);
      }
    });

    test("only quotes in the request's currency come back", async () => {
      const { port } = await make([...THREE("USD"), { carrierCode: "canada_post", serviceCode: "expedited", amount: "5.00", currency: "CAD" }]);
      const quotes = await port.quoteRates(rateRequest());
      assert.deepEqual(quotes.map((q) => q.currency), ["USD", "USD", "USD"]);
    });

    test("a request with no parcels, a weightless or half-measured parcel, bad customs or a currency Commerce does not hold is refused before the provider is asked", async () => {
      const harness = await make(THREE());
      const item = { description: "Cotton tee", quantity: 1, weightGrams: 200, valueMinor: 2500, currency: "USD" };
      for (const bad of [
        rateRequest({ parcels: [] }),
        rateRequest({ parcels: [{ weightGrams: 0 }] }),
        rateRequest({ parcels: [{ weightGrams: -5 }] }),
        rateRequest({ parcels: [{ weightGrams: 12.5 }] }),
        rateRequest({ parcels: [{ weightGrams: 100, lengthMm: 0 }] }),
        rateRequest({ parcels: [{ weightGrams: 100, lengthMm: 300 }] }),
        rateRequest({ parcels: [{ weightGrams: 100, lengthMm: 300, widthMm: 200 }] }),
        rateRequest({ currency: "usd" }),
        rateRequest({ currency: "KWD" }),
        rateRequest({ customs: [{ ...item, currency: "KWD" }] }),
        rateRequest({ customs: [{ ...item, currency: "BHD" }] }),
        rateRequest({ customs: [{ ...item, currency: "usd" }] }),
        rateRequest({ customs: [{ ...item, valueMinor: -1 }] }),
        rateRequest({ customs: [{ ...item, valueMinor: 12.5 }] }),
        rateRequest({ customs: [{ ...item, weightGrams: 0 }] }),
        rateRequest({ customs: [{ ...item, description: " " }] }),
        rateRequest({ reference: "" }),
      ]) {
        await assert.rejects(harness.port.quoteRates(bad), isCode("rejected"), JSON.stringify([bad.parcels, bad.currency, bad.customs]));
      }
      assert.equal(harness.calls(), 0);
    });

    test("an aborted request fails cleanly, before the provider is asked when it was aborted already", async () => {
      const harness = await make(THREE());
      await assert.rejects(harness.port.quoteRates(rateRequest({ signal: AbortSignal.abort() })), isCode("timeout", "unavailable"));
      assert.equal(harness.calls(), 0);
      harness.stall();
      const started = Date.now();
      await assert.rejects(harness.port.quoteRates(rateRequest({ signal: AbortSignal.timeout(50) })), isCode("timeout", "unavailable"));
      assert.ok(Date.now() - started < 2000, "the abort ends the request");
    });

    test("quoteRatesWithFallback answers with the fallback when the provider stalls, and with live rates when it answers", async () => {
      const harness = await make(THREE());
      const live = await quoteRatesWithFallback(harness.port, rateRequest(), FLAT, 2000);
      assert.equal(live.fellBack, false);
      assert.equal(live.quotes.length, 3);
      harness.stall();
      const started = Date.now();
      const slow = await quoteRatesWithFallback(harness.port, rateRequest(), FLAT, 100);
      assert.deepEqual(slow, { quotes: FLAT, fellBack: true, reason: "timeout" });
      assert.ok(Date.now() - started < 1000, "checkout does not wait past the deadline");
    });

    test("quoteRatesWithFallback gives the fallback when the provider has no rate, and throws a refused request", async () => {
      const harness = await make([]);
      assert.deepEqual(await quoteRatesWithFallback(harness.port, rateRequest(), FLAT), { quotes: FLAT, fellBack: true, reason: "no_rates" });
      await assert.rejects(quoteRatesWithFallback(harness.port, rateRequest({ parcels: [] }), FLAT), isCode("rejected"));
    });
  });
}
