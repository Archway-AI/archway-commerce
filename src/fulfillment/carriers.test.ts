import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CARRIERS, carrierByCompany, detectCarrier, normalizeNumber, resolveTracking, s10Valid } from "./carriers.ts";

/** A UPU S10 number with its check digit worked out, for the postal carriers' tests. */
const s10 = (prefix: string, serial: string, country: string) => {
  const sum = [...serial].reduce((n, d, i) => n + Number(d) * [8, 6, 4, 2, 3, 5, 9, 7][i], 0);
  const rest = 11 - (sum % 11);
  return `${prefix}${serial}${rest === 10 ? 0 : rest === 11 ? 5 : rest}${country}`;
};

describe("detectCarrier", () => {
  const cases: [string, string, string][] = [
    ["UPS", "1Z999AA10123456784", "UPS"],
    ["USPS IMpb", "9400111899223197428490", "USPS"],
    ["USPS 20", "03071790000312345678", "USPS"],
    ["FedEx Express 12", "123456789012", "FedEx"],
    ["FedEx Ground 15", "123456789012345", "FedEx"],
    ["FedEx Ground 96", "9611020987654312345678", "FedEx"],
    ["DHL Express 10", "1234567890", "DHL Express"],
    ["DHL Express piece id", "JJD0099999999", "DHL Express"],
    ["Royal Mail S10", s10("RM", "12345678", "GB"), "Royal Mail"],
    ["Canada Post 16", "7023210039414604", "Canada Post"],
    ["Canada Post S10", s10("RB", "87654321", "CA"), "Canada Post"],
    ["Australia Post S10", s10("LX", "23456789", "AU"), "Australia Post"],
    ["PostNL domestic", "3SABCD1234567", "PostNL"],
    ["PostNL S10", s10("LA", "11223344", "NL"), "PostNL"],
    ["DPD 14", "01234567890123", "DPD"],
  ];
  for (const [name, number, company] of cases) {
    test(name, () => assert.equal(detectCarrier(number)?.carrier.company, company, number));
  }
  test("spaces, dashes and lower case do not matter; the stored number is the person's", () => {
    assert.equal(detectCarrier("1z 999-aa1 0123 456 784")?.carrier.company, "UPS");
    assert.equal(normalizeNumber(" 1z 999-aa1 "), "1Z999AA1");
  });
  test("a number that fits no carrier, or a wrong S10, is not guessed", () => {
    assert.equal(detectCarrier("12345678901")?.carrier.company, "DHL Express", "GLS uses 11 digits too, but GLS is never detected, so DHL is the one match");
    assert.equal(detectCarrier("ABC"), null);
    assert.equal(detectCarrier(null), null);
    assert.equal(detectCarrier(s10("RM", "12345678", "GB").replace(/.$/, "XX")), null);
  });
  test("an S10 number with a wrong check digit is not a number of any carrier", () => {
    const good = s10("RM", "12345678", "GB");
    assert.equal(s10Valid(good), true);
    const bad = `${good.slice(0, 10)}${(Number(good[10]) + 1) % 10}GB`;
    assert.equal(s10Valid(bad), false);
    assert.equal(detectCarrier(bad), null);
  });
});

describe("tracking pages", () => {
  test("every carrier has one, and the number is encoded into it", () => {
    for (const c of CARRIERS) {
      const url = c.url("AB 12&3");
      assert.match(url, /^https:\/\//, c.key);
      assert.ok(url.includes("AB%2012%263"), `${c.key} encodes the number`);
    }
  });
  test("a company name finds its carrier in Shopify's spelling, an alias, or any case", () => {
    assert.equal(carrierByCompany("dhl express")?.key, "dhl_express");
    assert.equal(carrierByCompany("DHL")?.key, "dhl_express");
    assert.equal(carrierByCompany("Canada Post")?.key, "canada_post");
    assert.equal(carrierByCompany("Some Local Courier"), null);
  });
});

describe("resolveTracking: what a person typed always wins", () => {
  test("a number alone gets its company and page", () => {
    assert.deepEqual(resolveTracking({ trackingNumber: "1Z999AA10123456784" }), {
      trackingCompany: "UPS", trackingNumber: "1Z999AA10123456784", trackingUrl: "https://www.ups.com/track?loc=en_US&tracknum=1Z999AA10123456784",
    });
  });
  test("a company the person typed is kept even when the number looks like another carrier's", () => {
    const r = resolveTracking({ trackingNumber: "1Z999AA10123456784", trackingCompany: "Local Courier" });
    assert.equal(r.trackingCompany, "Local Courier");
    assert.equal(r.trackingUrl, null, "no template for a company we do not know");
  });
  test("a page the person typed is kept; an explicit null clears the company", () => {
    assert.equal(resolveTracking({ trackingNumber: "1Z999AA10123456784", trackingUrl: "https://mine.test/x" }).trackingUrl, "https://mine.test/x");
    assert.equal(resolveTracking({ trackingNumber: "1Z999AA10123456784", trackingCompany: null }).trackingCompany, null);
  });
  test("an unrecognised number stays plain", () => {
    assert.deepEqual(resolveTracking({ trackingNumber: "P1" }), { trackingCompany: null, trackingNumber: "P1", trackingUrl: null });
  });
});
