import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { MarketsManager } from "../../src/app/(admin)/markets/markets-manager.tsx";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import {
  buildMarketPayload, marketChanges, marketCountries,
  formatExchangeRate,
  marketCheckoutImpact,
  marketDeliveryImpact,
  type MarketRecord,
} from "../../src/lib/markets.ts";
import {
  computeRecoveryRate,
  reportedSessions,
  summarizeDiscountCampaigns,
} from "../../src/lib/marketing.ts";

const baseMarket: MarketRecord = {
  id: "gid://shopify/Market/1",
  uuid: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  handle: "europe",
  name: "Europe",
  status: "ACTIVE",
  enabled: true,
  primary: false,
  regions: [{ countryCode: "FR" }, { countryCode: "DE" }, { countryCode: "ES" }],
  currencySettings: { baseCurrency: "EUR", roundingEnabled: true },
  webPresence: { defaultLocale: "EN", alternateLocales: ["FR"] },
  priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" },
  priceAdjustment: { type: "PERCENTAGE_INCREASE", value: 5 },
  rounding: "ENDS_99",
  version: 1,
};

test("renaming a market preserves language overrides and stored rates", () => {
  expect(marketChanges({ name: "South", expectedVersion: 1, webPresence: { defaultLocale: "EN" },
    exchangeRate: { rate: "0.95", source: "manual" } }, baseMarket, "0.9500")).toEqual({ name: "South", expectedVersion: 1 });
});

test("identifies countries and the server catalog size before applying market pricing", () => {
  const html = renderToStaticMarkup(createElement(MarketsManager, {
    selected: baseMarket, count: 78, initialMarkets: [baseMarket], zones: [], exchangeRates: [], shopCurrency: "USD", canEdit: true,
  }));
  expect(html).toMatch(/market-currency.*market-locale.*market-tax.*market-adj-pct.*reset-market-defaults-btn/s);
  expect(html).not.toMatch(/<details[^>]*>(?:(?!<\/details>).)*market-adj-pct/s);
  expect(html).toContain("78 included products");
  expect(html).toContain("France");
  expect(html).toContain("Germany");
  expect(html).toContain("Spain");
  expect(html).toContain("cm.market.update");
});

test("keeps market actions inside the scrolling table and search outside", () => {
  const html = renderToStaticMarkup(createElement(MarketsManager, {
    initialMarkets: [baseMarket],
    zones: [],
    exchangeRates: [{ id: "er-1", baseCurrency: "USD", quoteCurrency: "EUR", rate: "0.9500000000", source: "manual", fetchedAt: "2026-12-12T00:00:00Z" }],
    shopCurrency: "USD",
    canEdit: true,
  }));
  expect(html).toMatch(/Search markets.*min-w-0 max-w-full overflow-x-auto[^"]*"><table class="[^"]*w-full[^"]*".*Edit Europe.*<\/table>/s);
  expect(html).toContain("EUR (1 USD = 0.95 EUR)");
  expect(html).not.toContain("0.9500000000");
  expect(html).toContain("min-w-[170px]");
});

describe("markets domain helpers (item 12a)", () => {
  test("computes shipping zone delivery impact per market country", () => {
    const zones = [
      {
        id: "z1",
        name: "EU West",
        active: true,
        countries: ["FR", "DE"],
        rates: [{ id: "r1", active: true }],
      },
      {
        id: "z2",
        name: "Inactive Spain",
        active: false,
        countries: ["ES"],
        rates: [{ id: "r2", active: true }],
      },
    ];
    const impact = marketDeliveryImpact(baseMarket.regions.map((r) => r.countryCode), zones);
    expect(impact.coveredCountries).toEqual(["FR", "DE"]);
    expect(impact.uncoveredCountries).toEqual(["ES"]);
    expect(impact.matchingZoneCount).toBe(1);
    expect(impact.tone).toBe("warning");
    expect(impact.summary).toContain("2 of 3 countries");

    const wildcardImpact = marketDeliveryImpact(["ES", "IT"], [
      { id: "z3", name: "Rest of world", active: true, countries: ["*"], rates: [{ id: "r3", active: true }] },
    ]);
    expect(wildcardImpact.uncoveredCountries).toEqual([]);
    expect(wildcardImpact.tone).toBe("success");

    const largeMissing = marketDeliveryImpact(["AD", "AL", "AT", "BA", "BE", "BG", "CH", "CY"], []);
    expect(largeMissing.uncoveredCountries).toHaveLength(8);
    expect(largeMissing.summary).toBe("0 of 8 countries covered · missing shipping zone for AD, AL, AT, BA, BE (+3 more)");
  });

  test("formats Postgres numeric(18,10) exchange rates cleanly and summarizes checkout impact", () => {
    expect(formatExchangeRate("1.5500000000")).toBe("1.55");
    expect(formatExchangeRate("0.9500000000")).toBe("0.95");
    expect(formatExchangeRate("1.5000000000")).toBe("1.50");
    expect(formatExchangeRate("1.0000000000")).toBe("1");
    expect(formatExchangeRate("20.1500000000")).toBe("20.15");
    expect(formatExchangeRate("0.9234500000")).toBe("0.92345");

    const impact = marketCheckoutImpact(baseMarket, "USD", { baseCurrency: "USD", quoteCurrency: "EUR", rate: "0.9200000000", source: "manual", fetchedAt: "2026-12-12T00:00:00Z" });
    expect(impact.currencySummary).toBe("EUR (1 USD = 0.92 EUR)");
    expect(impact.taxSummary).toBe("Tax-inclusive prices");
    expect(impact.pricingSummary).toContain("+5%");
    expect(impact.pricingSummary).toContain(".99 rounding");
  });

  test("validates and builds market create/update payload including required exchange rate for foreign currency", () => {
    const missingRate = buildMarketPayload({
      mode: "create",
      name: "United Kingdom",
      enabled: true,
      countries: ["GB"],
      currency: "GBP",
      shopCurrency: "USD",
      hasStoredRate: false,
      manualRate: "",
      taxInclusive: true,
      adjustmentType: "PERCENTAGE_INCREASE",
      adjustmentPercent: "0",
      rounding: "none",
      defaultLocale: "EN",
    });
    expect(missingRate.ok).toBe(false);
    if (!missingRate.ok) expect(missingRate.error).toMatch(/exchange rate/i);

    const valid = buildMarketPayload({
      mode: "create",
      name: "United Kingdom",
      enabled: true,
      countries: ["gb", "GB", "ie"],
      currency: "GBP",
      shopCurrency: "USD",
      hasStoredRate: false,
      manualRate: "0.79",
      taxInclusive: true,
      adjustmentType: "PERCENTAGE_INCREASE",
      adjustmentPercent: "2.5",
      rounding: "ends_99",
      defaultLocale: "en",
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.body).toMatchObject({
        name: "United Kingdom",
        status: "ACTIVE",
        regions: [{ countryCode: "GB" }, { countryCode: "IE" }],
        currencySettings: { baseCurrency: "GBP" },
        exchangeRate: { rate: "0.79", source: "manual" },
        priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" },
        priceAdjustment: { type: "PERCENTAGE_INCREASE", value: 2.5 },
        rounding: "ENDS_99",
        webPresence: { defaultLocale: "EN" },
      });
    }
  });
});

describe("marketing overview helpers (item 12b)", () => {
  test("distinguishes an unmeasured session count from a tracked quiet period", () => {
    expect(reportedSessions(undefined, true)).toBeNull();
    expect(reportedSessions({ sessions: 0, orders: 11 }, true)).toBeNull();
    expect(reportedSessions({ sessions: 0, orders: 0 }, false)).toBeNull();
    expect(reportedSessions({ sessions: 0, orders: 0 }, true)).toBe(0);
    expect(reportedSessions({ sessions: 42, orders: 11 }, false)).toBe(42);
  });

  test("shows server-side sessions with no pixel connected, and a dash only when there is neither a pixel nor a session (ANALYTICS-SESSIONS1)", () => {
    const activePixelCount = 0;
    expect(reportedSessions({ sessions: 3, orders: 3 }, activePixelCount > 0)).toBe(3);
    expect(reportedSessions({ sessions: 1, orders: 0 }, activePixelCount > 0)).toBe(1);
    expect(reportedSessions({ sessions: 0, orders: 0 }, activePixelCount > 0)).toBeNull();
    expect(reportedSessions({ sessions: 0, orders: 4 }, activePixelCount > 0)).toBeNull();
  });

  test("computes abandoned checkout recovery rate safely", () => {
    expect(computeRecoveryRate(0, 0)).toBeNull();
    expect(computeRecoveryRate(1, 4)).toBe(25);
    expect(computeRecoveryRate(2, 3)).toBe(66.7);
  });

  test("summarizes active and scheduled discount campaigns alongside report attribution", () => {
    const summary = summarizeDiscountCampaigns(
      [
        { id: "d1", code: "WELCOME10", title: "Welcome 10%", method: "code", active: true, startsAt: "2026-01-01T00:00:00Z", endsAt: null },
        { id: "d2", code: null, title: "Holiday Auto", method: "automatic", active: true, startsAt: "2027-01-01T00:00:00Z", endsAt: null },
        { id: "d3", code: "OLD5", title: "Old", method: "code", active: false, startsAt: "2025-01-01T00:00:00Z", endsAt: null },
      ],
      [
        { discount_id: "d1", code: "WELCOME10", title: "Welcome 10%", orders: 4, net_sales: 12000, discounts: 1200 },
      ],
      new Date("2026-12-12T12:00:00Z"),
    );
    expect(summary.activeCount).toBe(1);
    expect(summary.scheduledCount).toBe(1);
    expect(summary.attributedOrders).toBe(4);
    expect(summary.attributedNetSalesMinor).toBe(12000);
    expect(summary.rows[0]?.code).toBe("WELCOME10");
  });
});

test("market search finds names and codes and keeps custom selections available for removal", () => {
  expect(marketCountries(" canada ", [])).toContainEqual({ code: "CA", name: "Canada" });
  expect(marketCountries("GB", []).map(c => c.code)).toEqual(["GB"]);
  expect(marketCountries("", ["CA", "UY"]).filter(c => c.code === "CA")).toHaveLength(1);
  expect(marketCountries("Uruguay", ["UY"]).map(c => c.code)).toEqual(["UY"]);
  expect(marketCountries("nowhere", ["UY"])).toEqual([]);
});
