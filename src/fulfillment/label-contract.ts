// The contract every label adapter must meet. An adapter's test file calls `labelContract` with a way to make an adapter against a fresh provider
// (a real adapter's test points it at a local mock of the provider's API) that can count the labels paid for and scan a parcel as the carrier
// would. An adapter that also quotes rates passes `rates` and the rate-then-buy path is tested too. The tests register with node:test inside the function.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { LabelPortError } from "./label-port.ts";
import type { LabelPort, LabelRequest } from "./label-port.ts";
import { RATE_DESTINATION, RATE_ORIGIN, rateRequest } from "./rate-contract.ts";
import type { ShippingRatePort } from "./rate-port.ts";

export type LabelHarness = {
  port: LabelPort;
  /** How many labels the provider has charged for. */
  purchases: () => number;
  /** The carrier scans the label's parcel: it has shipped. */
  ship: (labelId: string) => void;
  /** The same adapter's rate port, when it has one. */
  rates?: ShippingRatePort;
  /** The provider's name for USPS Priority Mail, which the mock offers between the contract addresses. Default `usps` / `usps_priority_mail`. */
  service?: { carrierCode: string; serviceCode: string };
};

/** A direct buy of USPS Priority Mail between the two contract addresses, in the harness's names for it. */
export const labelRequest = (harness: Pick<LabelHarness, "service">, reference: string, extra: Partial<LabelRequest> = {}): LabelRequest => ({
  reference, origin: RATE_ORIGIN, destination: RATE_DESTINATION, parcel: { weightGrams: 750 }, carrierCode: "usps", serviceCode: "usps_priority_mail", ...harness.service, ...extra,
});
const isCode = (code: LabelPortError["code"]) => (e: unknown) => e instanceof LabelPortError && e.code === code;
const CUSTOMS_ITEM = { description: "Cotton tee", quantity: 1, weightGrams: 200, valueMinor: 2500, currency: "USD" };

export function labelContract(label: string, make: () => LabelHarness | Promise<LabelHarness>) {
  describe(`label port contract: ${label}`, () => {
    test("names its provider in lower case", async () => {
      assert.match((await make()).port.provider, /^[a-z][a-z0-9_]*$/);
    });

    test("a purchased label has an id, tracking, a file and a whole-minor-unit cost", async () => {
      const harness = await make();
      const { port } = harness;
      const bought = await port.purchaseLabel(labelRequest(harness, "ful-1"));
      assert.ok(bought.labelId);
      assert.equal(bought.provider, port.provider);
      assert.equal(bought.status, "purchased");
      assert.deepEqual(Object.keys(bought.tracking).sort(), ["company", "number", "url"]);
      assert.ok(bought.tracking.number);
      assert.equal(bought.tracking.company, "USPS");
      assert.match(bought.tracking.url ?? "", /^https:\/\//);
      assert.match(bought.labelUrl ?? "", /^https?:\/\//);
      assert.ok(Number.isSafeInteger(bought.costMinor) && bought.costMinor >= 0);
      assert.match(bought.currency, /^[A-Z]{3}$/);
      assert.equal(bought.format, "pdf");
      assert.equal(bought.isReturn, false);
    });

    test("buying twice with one reference is one label, paid once", async () => {
      const harness = await make();
      const a = await harness.port.purchaseLabel(labelRequest(harness, "ful-2"));
      const b = await harness.port.purchaseLabel(labelRequest(harness, "ful-2"));
      assert.equal(b.labelId, a.labelId);
      assert.equal(b.tracking.number, a.tracking.number);
      assert.equal(harness.purchases(), 1);
      const other = await harness.port.purchaseLabel(labelRequest(harness, "ful-3"));
      assert.notEqual(other.labelId, a.labelId);
      assert.equal(harness.purchases(), 2);
    });

    test("a label without a reference, or without a rate or the details to buy one, is refused before anything is paid", async () => {
      const harness = await make();
      for (const bad of [
        labelRequest(harness, ""),
        labelRequest(harness, "   "),
        { reference: "ful-4" },
        labelRequest(harness, "ful-4", { carrierCode: undefined }),
        labelRequest(harness, "ful-4", { destination: undefined }),
        labelRequest(harness, "ful-4", { parcel: { weightGrams: 0 } }),
        labelRequest(harness, "ful-4", { parcel: { weightGrams: 750, lengthMm: 300 } }),
        labelRequest(harness, "ful-4", { parcel: { weightGrams: 750, lengthMm: 300, widthMm: 200, heightMm: 0 } }),
        labelRequest(harness, "ful-4", { customs: [{ ...CUSTOMS_ITEM, currency: "KWD" }] }),
        labelRequest(harness, "ful-4", { customs: [{ ...CUSTOMS_ITEM, currency: "BHD" }] }),
        labelRequest(harness, "ful-4", { customs: [{ ...CUSTOMS_ITEM, currency: "usd" }] }),
        labelRequest(harness, "ful-4", { customs: [{ ...CUSTOMS_ITEM, valueMinor: -1 }] }),
        labelRequest(harness, "ful-4", { customs: [{ ...CUSTOMS_ITEM, valueMinor: 9.99 }] }),
        labelRequest(harness, "ful-4", { customs: [{ ...CUSTOMS_ITEM, weightGrams: 1.5 }] }),
        { reference: "ful-4", rateId: "some-rate", shipmentId: "some-shipment", customs: [{ ...CUSTOMS_ITEM, currency: "KWD" }] },
      ]) {
        await assert.rejects(harness.port.purchaseLabel(bad as LabelRequest), isCode("rejected"), JSON.stringify(bad).slice(0, 80));
      }
      assert.equal(harness.purchases(), 0);
    });

    test("getLabel reads what was bought, and null for a stranger", async () => {
      const harness = await make();
      const { port } = harness;
      const bought = await port.purchaseLabel(labelRequest(harness, "ful-5"));
      assert.deepEqual(await port.getLabel(bought.labelId), bought);
      assert.equal(await port.getLabel("nope-unknown"), null);
    });

    test("a label that has not shipped can be voided, twice", async () => {
      const harness = await make();
      const { port } = harness;
      const bought = await port.purchaseLabel(labelRequest(harness, "ful-6"));
      const voided = await port.voidLabel(bought.labelId);
      assert.equal(voided.status, "voided");
      assert.equal(voided.labelId, bought.labelId);
      assert.equal((await port.voidLabel(bought.labelId)).status, "voided");
      assert.equal((await port.getLabel(bought.labelId))?.status, "voided");
    });

    test("voiding a label the provider never saw is not_found", async () => {
      await assert.rejects((await make()).port.voidLabel("nope-unknown"), isCode("not_found"));
    });

    test("a label whose parcel the carrier has scanned cannot be voided", async () => {
      const harness = await make();
      const bought = await harness.port.purchaseLabel(labelRequest(harness, "ful-7"));
      harness.ship(bought.labelId);
      await assert.rejects(harness.port.voidLabel(bought.labelId), isCode("already_shipped"));
      assert.equal((await harness.port.getLabel(bought.labelId))?.status, "purchased");
    });

    test("a prepaid return label says so, and a ZPL label is a ZPL label", async () => {
      const harness = await make();
      const { port } = harness;
      const ret = await port.purchaseLabel(labelRequest(harness, "ret-1", { isReturn: true, origin: RATE_DESTINATION, destination: RATE_ORIGIN }));
      assert.equal(ret.isReturn, true);
      assert.equal((await port.getLabel(ret.labelId))?.isReturn, true);
      const zpl = await port.purchaseLabel(labelRequest(harness, "ful-8", { format: "zpl" }));
      assert.equal(zpl.format, "zpl");
      assert.match(zpl.labelUrl ?? "", /^https?:\/\//);
    });

    test("a quoted rate can be bought, at the quoted price, once", async (t) => {
      const harness = await make();
      if (!harness.rates) return t.skip("the adapter quotes no rates");
      const [quote] = await harness.rates.quoteRates(rateRequest({ reference: "ful-9" }));
      assert.ok(quote, "the provider quotes a rate");
      const request = { reference: "ful-9", rateId: quote.rateId, shipmentId: quote.shipmentId };
      const bought = await harness.port.purchaseLabel(request);
      assert.equal(bought.status, "purchased");
      assert.equal(bought.costMinor, quote.amountMinor);
      assert.equal(bought.currency, quote.currency);
      assert.equal((await harness.port.purchaseLabel(request)).labelId, bought.labelId);
      assert.equal(harness.purchases(), 1);
    });

    test("a retry with a fresh quote after a paid call timed out returns the first label and pays nothing more", async (t) => {
      const harness = await make();
      if (!harness.rates) return t.skip("the adapter quotes no rates");
      // Call 1 pays, but its answer is lost; the caller quotes again and retries with the new rate under the same reference.
      const [first] = await harness.rates.quoteRates(rateRequest({ reference: "ful-10" }));
      const paid = await harness.port.purchaseLabel({ reference: "ful-10", rateId: first.rateId, shipmentId: first.shipmentId });
      const [second] = await harness.rates.quoteRates(rateRequest({ reference: "ful-10" }));
      assert.notEqual(second.rateId, first.rateId);
      const retried = await harness.port.purchaseLabel({ reference: "ful-10", rateId: second.rateId, shipmentId: second.shipmentId });
      assert.equal(retried.labelId, paid.labelId);
      assert.equal(retried.tracking.number, paid.tracking.number);
      assert.equal(harness.purchases(), 1);
    });

    test("a rate already bought for one reference is refused to another, never handed over", async (t) => {
      const harness = await make();
      if (!harness.rates) return t.skip("the adapter quotes no rates");
      for (const [owner, intruder, tagged] of [["ful-11", "ful-12", true], ["ful-13", "ful-14", false]] as const) {
        const [quote] = await harness.rates.quoteRates(rateRequest(tagged ? { reference: owner } : {}));
        const bought = await harness.port.purchaseLabel({ reference: owner, rateId: quote.rateId, shipmentId: quote.shipmentId });
        await assert.rejects(harness.port.purchaseLabel({ reference: intruder, rateId: quote.rateId, shipmentId: quote.shipmentId }), isCode("rejected"), intruder);
        assert.equal((await harness.port.getLabel(bought.labelId))?.status, "purchased");
      }
      assert.equal(harness.purchases(), 2);
    });

    test("a reference whose label is voided is spent: buying again under it is refused and pays nothing", async () => {
      const harness = await make();
      const bought = await harness.port.purchaseLabel(labelRequest(harness, "ful-15"));
      await harness.port.voidLabel(bought.labelId);
      await assert.rejects(harness.port.purchaseLabel(labelRequest(harness, "ful-15")), isCode("rejected"));
      assert.equal(harness.purchases(), 1);
    });
  });
}
