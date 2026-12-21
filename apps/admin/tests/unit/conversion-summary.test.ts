import { describe, expect, it } from "vitest";
import { extractConversionSummary } from "../../src/lib/conversion-summary.ts";

const pairs = (...args: Parameters<typeof extractConversionSummary>) => Object.fromEntries(extractConversionSummary(...args).map((r) => [r.label, r.value]));
const convert = (key: string, value: string) => ({ namespace: "archway_convert", key, value });

describe("extractConversionSummary", () => {
  it("is empty without attribution data", () => {
    expect(extractConversionSummary([], [])).toEqual([]);
    expect(extractConversionSummary(null, undefined)).toEqual([]);
    expect(extractConversionSummary(
      [{ namespace: "custom", key: "source", value: "warehouse" }, convert("utm_source", "  ")],
      [{ key: "gift_message", value: "Happy birthday" }, { key: "_cart_token", value: "secret" }],
    )).toEqual([]);
  });

  it("reads plain and underscore attributes in a fixed order", () => {
    expect(extractConversionSummary([], [
      { key: "_utm_campaign", value: "spring" }, { key: "utm_medium", value: "email" }, { key: "UTM_Source", value: "newsletter" },
      { key: "utm_content", value: "hero" }, { key: "_utm_term", value: "tee" }, { key: "channel", value: "Online Store" },
    ]).map((r) => [r.label, r.value])).toEqual([
      ["Source", "newsletter"], ["Channel", "Online Store"], ["Medium", "email"], ["Campaign", "spring"], ["Content", "hero"], ["Term", "tee"],
    ]);
  });

  it("prefers attribution metafields, then other metafields, plain attributes and underscore attributes", () => {
    const attributes = [{ key: "_utm_source", value: "internal" }, { key: "utm_source", value: "plain" }];
    const custom = { namespace: "custom", key: "attribution_source", value: "custom" };
    expect(pairs([custom, convert("utm_source", "convert")], attributes).Source).toBe("convert");
    expect(pairs([custom], attributes).Source).toBe("custom");
    expect(pairs([], attributes).Source).toBe("plain");
  });

  it("keeps other fields of the attribution namespaces and accepts their short names", () => {
    expect(pairs([convert("first_touch", "podcast"), { namespace: "attribution", key: "source", value: "partner" }, { namespace: "custom", key: "color", value: "red" }], []))
      .toEqual({ Source: "partner", "First touch": "podcast" });
  });

  it("strips credentials, queries and fragments from addresses", () => {
    expect(pairs([], [
      { key: "landing_site", value: "/products/tee?token=SECRET&email=a%40b.co#x" },
      { key: "referring_site", value: "https://user:pass@example.com/post?q=private" },
    ])).toEqual({ "Landing page": "/products/tee", Referrer: "https://example.com/post" });
    expect(pairs([convert("last_page", "https://example.com/a?token=SECRET")], [])).toEqual({ "Last page": "https://example.com/a" });
    expect(pairs([], [{ key: "referrer", value: "android-app://com.example.app/?id=1" }]).Referrer).toBe("android-app://com.example.app/");
  });

  it("names the ad network without showing the click ID", () => {
    const rows = extractConversionSummary([convert("gclid", "CLICK1")], [{ key: "_fbclid", value: "CLICK2" }, { key: "ttclid", value: "CLICK3" }]);
    expect(rows).toEqual([{ id: "ad-click", label: "Ad click", value: "Google Ads, Meta, TikTok" }]);
  });

  it("truncates long values without splitting a character", () => {
    const value = pairs([], [{ key: "utm_campaign", value: "😀".repeat(200) }]).Campaign!;
    expect(value).toBe(`${"😀".repeat(119)}…`);
  });
});
