import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CustomerImportPreview } from "../../src/components/customer-import-preview.tsx";
import { Preview } from "../../src/app/(admin)/settings/checkout/theme/checkout-preview.tsx";
import {
  buildMarketPreview,
  defaultPreviewMarketId,
  marketOptionLabel,
} from "../../src/app/(admin)/settings/checkout/theme/market-preview.ts";
import { asValues } from "../../src/app/(admin)/settings/checkout/theme/theme-model.ts";
import {
  parseCsvText,
  parseCustomersCsv,
  parseProductsCsv,
  sampleCsvFor,
  slugifyHandle,
} from "../../src/lib/csv-import.ts";
import {
  purchaseOrderBulkEligibility,
  summarizeBulkInvOutcome,
  transferBulkEligibility,
} from "../../src/lib/inv/bulk-actions.ts";
import type { ExchangeRateRecord, MarketRecord } from "../../src/lib/markets.ts";
import type { LegacyCheckoutTheme } from "../../src/lib/settings-types.ts";

const sampleTheme: LegacyCheckoutTheme = {
  accentColor: "#0F766E",
  accentHoverColor: "#115E59",
  backgroundColor: "#FFFFFF",
  summaryPanelColor: "#F8F7F5",
  headerBackgroundColor: "#FFFFFF",
  headerTextColor: "#1C1917",
  logoUrl: null,
  logoMaxHeightPx: 40,
  borderRadiusPx: 6,
  fontFamily: "system",
  emailHeaderNote: null,
  emailFooterNote: null,
};

const usMarket: MarketRecord = {
  id: "m-us",
  uuid: "00000000-0000-0000-0000-000000000001",
  handle: "united-states",
  name: "United States",
  status: "ACTIVE",
  enabled: true,
  primary: true,
  regions: [{ countryCode: "US" }],
  currencySettings: { baseCurrency: "USD", roundingEnabled: false },
  webPresence: { defaultLocale: "EN", alternateLocales: [] },
  priceInclusions: { taxPricingStrategy: "ADD_TAXES_AT_CHECKOUT" },
  priceAdjustment: { type: "PERCENTAGE_INCREASE", value: 0 },
  rounding: "none",
  version: 1,
};

const ukMarket: MarketRecord = {
  id: "m-uk",
  uuid: "00000000-0000-0000-0000-000000000002",
  handle: "united-kingdom",
  name: "United Kingdom",
  status: "ACTIVE",
  enabled: true,
  primary: false,
  regions: [{ countryCode: "GB" }],
  currencySettings: { baseCurrency: "GBP", roundingEnabled: true },
  webPresence: { defaultLocale: "EN", alternateLocales: [] },
  priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" },
  priceAdjustment: { type: "PERCENTAGE_INCREASE", value: 10 },
  rounding: "ends_99",
  version: 1,
};

const jpMarket: MarketRecord = {
  id: "m-jp",
  uuid: "00000000-0000-0000-0000-000000000003",
  handle: "japan",
  name: "Japan",
  status: "ACTIVE",
  enabled: true,
  primary: false,
  regions: [{ countryCode: "JP" }],
  currencySettings: { baseCurrency: "JPY", roundingEnabled: true },
  webPresence: { defaultLocale: "JA", alternateLocales: [] },
  priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" },
  priceAdjustment: { type: "PERCENTAGE_INCREASE", value: 0 },
  rounding: "WHOLE_UNIT",
  version: 1,
};

const caWholeMarket: MarketRecord = {
  ...ukMarket,
  id: "m-ca",
  handle: "canada",
  name: "Canada",
  regions: [{ countryCode: "CA" }],
  currencySettings: { baseCurrency: "CAD", roundingEnabled: true },
  priceInclusions: { taxPricingStrategy: "ADD_TAXES_AT_CHECKOUT" },
  priceAdjustment: { type: "PERCENTAGE_INCREASE", value: 0 },
  rounding: "WHOLE_UNIT",
};

const rates: ExchangeRateRecord[] = [
  {
    id: "r-1",
    baseCurrency: "USD",
    quoteCurrency: "GBP",
    rate: "0.80",
    source: "manual",
    fetchedAt: "2026-12-22T00:00:00Z",
  },
  {
    id: "r-2",
    baseCurrency: "USD",
    quoteCurrency: "JPY",
    rate: "150",
    source: "manual",
    fetchedAt: "2026-12-22T00:00:00Z",
  },
  {
    id: "r-3",
    baseCurrency: "USD",
    quoteCurrency: "CAD",
    rate: "1.36",
    source: "manual",
    fetchedAt: "2026-12-22T00:00:00Z",
  },
];

describe("checkout theme market preview switcher", () => {
  it("picks the primary market by default and matches engine nearest-point rounding across currencies", () => {
    expect(defaultPreviewMarketId([ukMarket, usMarket])).toBe("m-us");
    expect(marketOptionLabel(usMarket)).toBe("United States (USD · Primary)");
    expect(marketOptionLabel(ukMarket)).toBe("United Kingdom (GBP)");

    const usCtx = buildMarketPreview(usMarket, "USD", rates);
    expect(usCtx.countryName).toBe("United States");
    expect(usCtx.formattedPrice).toBe("$24.00");
    expect(usCtx.taxNote).toBeNull();

    // $24.00 * 0.80 = 19.20 -> +10% = 21.12 -> nearest .99 point (roundPrice) => £20.99
    const ukCtx = buildMarketPreview(ukMarket, "USD", rates);
    expect(ukCtx.countryName).toBe("United Kingdom");
    expect(ukCtx.formattedPrice).toBe("£20.99");
    expect(ukCtx.taxNote).toBe("Taxes included");
    expect(ukCtx.summaryNote).toContain("GBP");
    expect(ukCtx.summaryNote).toContain("+10%");
    expect(ukCtx.summaryNote).toContain("Taxes included");

    // $24.00 * 1.36 = 32.64 -> WHOLE_UNIT => CA$33.00
    const caCtx = buildMarketPreview(caWholeMarket, "USD", rates);
    expect(caCtx.countryName).toBe("Canada");
    expect(caCtx.formattedPrice).toBe("CA$33.00");

    // Zero-decimal currency (JPY): $24.00 * 150 = ¥3,600
    const jpCtx = buildMarketPreview(jpMarket, "USD", rates);
    expect(jpCtx.countryName).toBe("Japan");
    expect(jpCtx.formattedPrice).toBe("¥3,600");
    expect(jpCtx.taxNote).toBe("Taxes included");

    // Zero stays zero under ends_99
    expect(buildMarketPreview(ukMarket, "USD", rates, 0).formattedPrice).toBe("£0.00");

    const html = renderToStaticMarkup(
      createElement(Preview, { shopName: "Demo", v: asValues(sampleTheme), marketPreview: ukCtx }),
    );
    expect(html).toContain("United Kingdom");
    expect(html).toContain("£20.99");
    expect(html).toContain("Taxes included");
  });
});

describe("transfers and purchase orders list bulk selection helpers", () => {
  it("filters eligible transfer actions strictly by lifecycle status", () => {
    const rows = [
      { id: "t1", name: "#T0001", status: "DRAFT" as const, version: 1 },
      { id: "t2", name: "#T0002", status: "IN_TRANSIT" as const, version: 2 },
      { id: "t3", name: "#T0003", status: "TRANSFERRED" as const, version: 3 },
      { id: "t4", name: "#T0004", status: "CANCELED" as const, version: 4 },
    ];
    const elig = transferBulkEligibility(rows, new Set(["t1", "t2", "t3", "t4"]));
    expect(elig.shippable.map((x) => x.id)).toEqual(["t1"]);
    expect(elig.cancelable.map((x) => x.id)).toEqual(["t1", "t2"]);
    expect(elig.deletable.map((x) => x.id)).toEqual(["t1", "t4"]);
  });

  it("filters eligible purchase order actions strictly by lifecycle status", () => {
    const rows = [
      { id: "p1", name: "#PO0001", status: "DRAFT" as const, version: 1 },
      { id: "p2", name: "#PO0002", status: "ORDERED" as const, version: 2 },
      { id: "p3", name: "#PO0003", status: "PARTIALLY_RECEIVED" as const, version: 3 },
      { id: "p4", name: "#PO0004", status: "RECEIVED" as const, version: 4 },
      { id: "p5", name: "#PO0005", status: "CLOSED" as const, version: 5 },
    ];
    const elig = purchaseOrderBulkEligibility(rows, new Set(["p1", "p2", "p3", "p4", "p5"]));
    expect(elig.orderable.map((x) => x.id)).toEqual(["p1"]);
    expect(elig.closable.map((x) => x.id)).toEqual(["p2", "p3"]);
    expect(elig.deletable.map((x) => x.id)).toEqual(["p1"]);
  });

  it("summarizes full success, owner-approval pending, conflict, and partial failure outcomes accurately", () => {
    expect(
      summarizeBulkInvOutcome("transfer", "transfers", "Marked in transit", [
        { label: "#T1", result: { kind: "ok", data: {} } },
        { label: "#T2", result: { kind: "ok", data: {} } },
      ]),
    ).toEqual({ kind: "ok", message: "Marked in transit 2 transfers." });

    expect(
      summarizeBulkInvOutcome("purchase order", "purchase orders", "Closed", [
        { label: "#PO1", result: { kind: "pending", requestId: "req-1", reason: "Owner review" } },
      ]),
    ).toEqual({ kind: "pending", requestId: "req-1" });

    const conflict = summarizeBulkInvOutcome("transfer", "transfers", "Canceled", [
      { label: "#T1", result: { kind: "conflict", message: "stale" } },
    ]);
    expect(conflict).toEqual({
      kind: "conflict",
      message: "1 transfer could not be updated (#T1 changed since this page loaded).",
    });

    const partial = summarizeBulkInvOutcome("transfer", "transfers", "Canceled", [
      { label: "#T1", result: { kind: "ok", data: {} } },
      { label: "#T2", result: { kind: "error", message: "Already received", userErrors: [] } },
    ]);
    expect(partial.kind).toBe("error");
    if (partial.kind !== "error") throw new Error("expected error notice");
    expect(partial.message).toContain("Canceled 1 transfer.");
    expect(partial.message).toContain("#T2: Already received");
  });
});

describe("generic CSV import parser for products and customers", () => {
  it("parses RFC-4180 CSV with BOM, quoted commas, escaped quotes, and multiline cells", () => {
    const csv = '\uFEFFHandle,Title,Description\r\ntee,"Classic ""Cotton"" Tee","Line 1\nLine 2, soft"';
    const parsed = parseCsvText(csv);
    expect(parsed.headers).toEqual(["handle", "title", "description"]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]!.values).toEqual(["tee", 'Classic "Cotton" Tee', "Line 1\nLine 2, soft"]);
  });

  it("groups Shopify multi-variant CSVs with blank continuation Option Names and catches invalid rows", () => {
    const sample = parseProductsCsv(sampleCsvFor("products"), "USD");
    expect(sample.errors).toEqual([]);
    expect(sample.items).toHaveLength(2);
    expect(sample.items[0]!.handle).toBe("canvas-tote");
    expect(sample.items[0]!.variantCount).toBe(2);
    expect(sample.items[0]!.priceDisplay).toBe("$28.00");
    expect(sample.items[0]!.createBody).toMatchObject({
      handle: "canvas-tote",
      title: "Canvas Tote",
      status: "active",
      vendor: "Northwind",
      productType: "Bags",
      tags: ["accessories", "everyday"],
      variants: [
        { priceMinor: 2800, sku: "TOTE-NAT-01", options: [{ name: "Color", value: "Natural" }], taxable: true, requiresShipping: true },
        { priceMinor: 2800, sku: "TOTE-SLT-01", options: [{ name: "Color", value: "Slate" }], taxable: true, requiresShipping: true },
      ],
    });
    expect(sample.items[1]!.createBody.variants).toEqual([
      { priceMinor: 1650, sku: "MUG-12OZ", taxable: true, requiresShipping: true },
    ]);

    // Standard Shopify export omits Option1 Name on continuation rows
    const shopifyContinuation = parseProductsCsv(
      [
        "Handle,Title,Option1 Name,Option1 Value,Variant SKU,Variant Price,Status",
        "hoodie,Fleece Hoodie,Size,Small,HD-S,55.00,active",
        "hoodie,,,Medium,HD-M,55.00,",
        "hoodie,,,Large,HD-L,,",
      ].join("\n"),
      "USD",
    );
    expect(shopifyContinuation.items).toHaveLength(1);
    expect(shopifyContinuation.items[0]!.createBody.variants).toEqual([
      { priceMinor: 5500, sku: "HD-S", options: [{ name: "Size", value: "Small" }] },
      { priceMinor: 5500, sku: "HD-M", options: [{ name: "Size", value: "Medium" }] },
    ]);
    // Missing price on non-image continuation row is reported as an error rather than dropped silently
    expect(shopifyContinuation.errors).toHaveLength(1);
    expect(shopifyContinuation.errors[0]!.row).toBe(4);

    expect(slugifyHandle("  Heavy Cotton Tee!  ")).toBe("heavy-cotton-tee");
    expect(slugifyHandle("Shirt _ Large")).toBe("shirt-large");

    const bad = parseProductsCsv(
      [
        "Handle,Title,Variant Price,Status",
        "bad handle!!,Bad Handle,12.00,active",
        "good-item,Good Item,-5,active",
        "bad-status,Bad Status,10.00,bogus",
        "ok-item,Valid Unlisted,14.50,unlisted",
      ].join("\n"),
      "USD",
    );
    expect(bad.items).toHaveLength(1);
    expect(bad.items[0]!.status).toBe("unlisted");
    expect(bad.errors).toHaveLength(3);
  });

  it("previews source line numbers, recognized columns and skipped duplicates without changing submitted fields", () => {
    const result = parseCustomersCsv([
      "Email address,First_Name,Last Name,Note,Marketing",
      'hana@example.com,Hana,Ito,"two',
      'lines",unsubscribed',
      "invalid,Bad,Row,,",
      "",
      "dee@example.com,Dee,Marsh,,",
      "HANA@example.com,Duplicate,Row,,",
    ].join("\r\n"));
    expect(result.items.map((item) => item.rowNumber)).toEqual([2, 6]);
    expect(result.items[0]!.body).toEqual({
      email: "hana@example.com", source: "import", firstName: "Hana", lastName: "Ito",
      note: "two\r\nlines", emailMarketingConsent: { marketingState: "UNSUBSCRIBED" },
    });
    expect(result.errors.map((error) => error.row)).toEqual([4, 7]);
    expect(result.errors[1]!.message).toContain("row 2");
    const html = renderToStaticMarkup(createElement(CustomerImportPreview, { result }));
    expect(html).toContain("email address");
    expect(html).toContain("first_name");
    const rowHeaders = Array.from(html.matchAll(/<th scope="row"[^>]*>(.*?)<\/th>/g), (match) =>
      match[1]!.replace(/<[^>]+>/g, "").trim(),
    );
    expect(rowHeaders).toEqual(["Row 2", "Row 6"]);
    expect(html).toContain("Unsubscribed");
    expect(html).not.toContain("Duplicate");
    expect(html).not.toContain("Bad Row");
  });

  it("keeps the original header priority and identifies unmapped columns", () => {
    const result = parseCustomersCsv("Customer Email,Email,Email,First,Last\nignored@example.com,used@example.com,other@example.com,Test,Name");
    expect(result.columns).toEqual({ email: "email", firstName: undefined, lastName: undefined });
    expect(result.items[0]!.body).toEqual({ email: "used@example.com", source: "import" });
    const html = renderToStaticMarkup(createElement(CustomerImportPreview, { result }));
    expect(html.match(/Not mapped/g)).toHaveLength(2);
    expect(html).not.toContain("ignored@example.com");
  });

  it("parses customer CSV sample, preserves unsubscribed state, unescapes formula-guarded phones, and catches invalid rows", () => {
    const sample = parseCustomersCsv(sampleCsvFor("customers"));
    expect(sample.errors).toEqual([]);
    expect(sample.items).toHaveLength(2);
    expect(sample.items[0]!.body).toMatchObject({
      email: "alex.rivera@example.com",
      firstName: "Alex",
      lastName: "Rivera",
      taxExempt: false,
      tags: ["vip", "wholesale"],
      emailMarketingConsent: { marketingState: "SUBSCRIBED" },
      source: "import",
    });

    const optOut = parseCustomersCsv(
      [
        "Email,First Name,Phone,Accepts Email Marketing",
        "optout@example.com,Taylor,'+14155550101,unsubscribed",
      ].join("\n"),
    );
    expect(optOut.errors).toEqual([]);
    expect(optOut.items[0]!.marketingState).toBe("UNSUBSCRIBED");
    expect(optOut.items[0]!.body).toMatchObject({
      phone: "+14155550101",
      emailMarketingConsent: { marketingState: "UNSUBSCRIBED" },
    });

    const bad = parseCustomersCsv(
      [
        "Email,First Name,Default Address Address1,Default Address Country Code",
        "not-an-email,No,123 Main,US",
        "dup@example.com,First,,",
        "dup@example.com,Second,,",
        "nocountry@example.com,Missing,123 Main,",
      ].join("\n"),
    );
    expect(bad.items).toHaveLength(1);
    expect(bad.items[0]!.email).toBe("dup@example.com");
    expect(bad.errors).toHaveLength(3);
  });
});
