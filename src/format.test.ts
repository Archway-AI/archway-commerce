import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { decimal, fractionDigits, majorUnits, toMinor } from "./format.ts";
import { ga4Adapter, metaAdapter, segmentAdapter, tiktokAdapter } from "./serverevents/adapters.ts";
import { digitsOf } from "./importer/model.ts";
import { isTest, sourceFiles, withoutComments } from "./shop/files.ts";

/** Flags shipped files that divide minor-unit money values by a hardcoded 100 instead of using src/format.ts. */
export function findHardcodedDivideBy100(files: { path: string; code: string }[]): string[] {
  const problems: string[] = [];
  for (const { path, code } of files) {
    if (path === "src/format.ts") continue;
    if (/(?:\b(?:minor|Minor|cents)\b|\b(?:amount|price|value|total)Minor\b)[^;\n]{0,20}\/\s*100\b/.test(code)) {
      problems.push(`${path}: divides minor units by hardcoded 100; use majorUnits(minor, currency) or fractionDigits(currency) from src/format.ts`);
    }
  }
  return problems;
}

describe("currency-aware major/minor unit conversion", () => {
  test("fractionDigits, decimal, and toMinor respect zero-decimal currencies like JPY", () => {
    assert.equal(fractionDigits("USD"), 2);
    assert.equal(fractionDigits("JPY"), 0);
    assert.equal(fractionDigits("jpy"), 0);
    assert.equal(majorUnits(1234, "USD"), 12.34);
    assert.equal(majorUnits(1000, "JPY"), 1000);
    assert.equal(decimal(1234n, "USD"), "12.34");
    assert.equal(decimal(1000n, "JPY"), "1000.0");
    assert.equal(toMinor(1000, "JPY"), 1000);
    assert.equal(toMinor(12.34, "USD"), 1234);
  });

  test("server event adapters report zero-decimal currencies (JPY) without dividing by 100", () => {
    const jpyPurchase = {
      eventId: "evt_jpy_1",
      name: "purchase" as const,
      occurredAt: new Date("2026-12-06T00:00:00Z"),
      orderId: "9001",
      currency: "JPY",
      amountMinor: 1000,
      clientId: "cid-1",
    };
    const ga4 = ga4Adapter({ measurementId: "G", apiSecret: "s" }).build(jpyPurchase)!.body as { events: { params: { value: number } }[] };
    const meta = metaAdapter({ pixelId: "1", accessToken: "t" }).build(jpyPurchase)!.body as { data: { custom_data: { value: number } }[] };
    const tiktok = tiktokAdapter({ pixelCode: "1", accessToken: "t" }).build(jpyPurchase)!.body as { data: { properties: { value: number } }[] };
    const segment = segmentAdapter({ writeKey: "k" }).build(jpyPurchase)!.body as { properties: { total: number; revenue: number } };
    assert.equal(ga4.events[0].params.value, 1000);
    assert.equal(meta.data[0].custom_data.value, 1000);
    assert.equal(tiktok.data[0].properties.value, 1000);
    assert.equal(segment.properties.total, 1000);
    assert.equal(segment.properties.revenue, 1000);
  });

  test("no shipped file outside src/format.ts divides minor-unit money by hardcoded 100", () => {
    const shipped = sourceFiles("src").filter((f) => !isTest(f.path)).map((f) => ({ path: f.path, code: withoutComments(f.text) }));
    assert.deepEqual(findHardcodedDivideBy100(shipped), []);
  });
});

test("fractionDigits reads the currency table and gives what the old zero-decimal list gave, for every ISO code, either case and unknown codes", () => {
  const OLD_ZERO = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF"]);
  const iso: { minorUnits: Record<string, string[]> } = JSON.parse(readFileSync(new URL("money/fixtures/iso4217-20261208.json", import.meta.url), "utf8"));
  const codes = [...Object.values(iso.minorUnits).flat(), "XYZ", "ABC"];
  for (const code of [...codes, ...codes.map((c) => c.toLowerCase())]) assert.equal(fractionDigits(code), OLD_ZERO.has(code.toUpperCase()) ? 0 : 2, code);
  // The importer keeps its own copy of the list (importer/model.ts); it must agree on every upper-case code.
  for (const code of codes) assert.equal(digitsOf(code), fractionDigits(code), `importer ${code}`);
});
