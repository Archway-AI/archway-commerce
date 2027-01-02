// Deterministic "Shopify to Archway in 5 Minutes" migration benchmark CLI.
// Zero third-party dependencies. Runs on Node 24/26 native TypeScript without pnpm install.
//
// Usage:
//   node examples/shopify-import-rehearsal/benchmark.ts --skus 10000 --format markdown
//   ARCHWAY_OWNER_KEY='cmk_...' node examples/shopify-import-rehearsal/benchmark.ts \
//     --skus 1000 --orders 200 --mode live --api-url http://127.0.0.1:4318
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { performance } from "node:perf_hooks";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { csvLine, parseCsvRecords } from "../../src/importer/csv.ts";

export type BenchmarkMode = "dry-run" | "live";
export type ReportFormat = "markdown" | "json";
export type FieldSupportStatus = "supported" | "conditional" | "unsupported";

export type BenchmarkOptions = {
  skus: number;
  orders: number;
  customers?: number;
  collections?: number;
  batchSize: number;
  concurrency: number;
  seed: number;
  currency: string;
  mode: BenchmarkMode;
  format: ReportFormat;
  apiUrl: string;
  orgId: string;
  ownerKey?: string;
};

export type ResolvedBenchmarkOptions = {
  skus: number;
  orders: number;
  customers: number;
  collections: number;
  batchSize: number;
  concurrency: number;
  seed: number;
  currency: string;
  mode: BenchmarkMode;
  format: ReportFormat;
  apiUrl: string;
  orgId: string;
  ownerKey?: string;
};

export type BenchVariant = {
  sku: string;
  priceMinor: number;
  compareAtMinor: number | null;
  inventoryTracked: boolean;
  inventoryQty: number;
  inventoryPolicy: "deny" | "continue";
  taxable: boolean;
  requiresShipping: boolean;
  weightGrams: number;
  barcode: string;
  options: { name: string; value: string }[];
};

export type BenchProduct = {
  handle: string;
  title: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  tags: string[];
  status: "active" | "draft";
  collection: string;
  taxCode: string;
  seoTitle: string;
  seoDescription: string;
  material: string;
  variants: BenchVariant[];
};

export type FieldCompatibilityEntry = {
  field: string;
  scope: "catalog_csv" | "customers" | "orders";
  status: FieldSupportStatus;
  affectedRows: number;
  action: string;
};

export type CompatibilityDiff = {
  totalFieldsInspected: number;
  supportedFieldCount: number;
  conditionalFieldCount: number;
  unsupportedFieldCount: number;
  supportedFields: string[];
  conditionalFields: FieldCompatibilityEntry[];
  unsupportedFields: FieldCompatibilityEntry[];
};

export type LatencySummary = {
  batchCount: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
};

export type GeneratedDataset = {
  options: ResolvedBenchmarkOptions;
  catalogCsv: string;
  canonicalNdjson: string;
  expectedProducts: number;
  expectedSkus: number;
  expectedCollections: number;
  expectedCustomers: number;
  expectedOrders: number;
  expectedRefunds: number;
  expectedInventoryUnits: number;
  expectedCatalogValueMinor: string;
  expectedOrdersTotalMinor: string;
  expectedRefundedTotalMinor: string;
  catalogChecksum: string;
  historyChecksum: string;
  edgeCases: {
    utf8Products: number;
    multiOptionProducts: number;
    zeroInventorySkus: number;
    nonTaxableSkus: number;
    partiallyRefundedOrders: number;
    fullyRefundedOrders: number;
  };
  sourceFieldHits: Record<string, number>;
};

export type ParsedAudit = {
  products: BenchProduct[];
  collections: string[];
  customerLines: string[];
  orderLines: string[];
  parsedProducts: number;
  parsedSkus: number;
  parsedCollections: number;
  parsedCustomers: number;
  parsedOrders: number;
  parsedRefunds: number;
  parsedInventoryUnits: number;
  parsedCatalogValueMinor: string;
  parsedOrdersTotalMinor: string;
  parsedRefundedTotalMinor: string;
  parsedCatalogChecksum: string;
  parsedHistoryChecksum: string;
  errors: string[];
  compatibility: CompatibilityDiff;
};

export type BenchmarkReport = {
  schemaVersion: "archway.migration-benchmark.v1";
  mode: BenchmarkMode;
  modeDetail: string;
  nodeVersion: string;
  platform: string;
  seed: number;
  currency: string;
  batchSize: number;
  concurrency: number;
  dataset: {
    products: number;
    skus: number;
    collections: number;
    customers: number;
    orders: number;
    refunds: number;
    catalogCsvBytes: number;
    canonicalNdjsonBytes: number;
    edgeCases: GeneratedDataset["edgeCases"];
  };
  timing: {
    generationMs: number;
    parseValidationMs: number;
    importMs: number;
    totalMs: number;
    importSkusPerSec: number;
    endToEndSkusPerSec: number;
    importRecordsPerSec: number;
    underFiveMinutes: boolean;
    batchLatencyMs: LatencySummary;
  };
  integrity: {
    sourceSkus: number;
    importedSkus: number;
    skuDelta: number;
    sourceProducts: number;
    importedProducts: number;
    sourceCollections: number;
    importedCollections: number;
    sourceCustomers: number;
    importedCustomers: number;
    sourceOrders: number;
    importedOrders: number;
    sourceInventoryUnits: number;
    importedInventoryUnits: number;
    totalCatalogValueMinor: string;
    totalOrdersMinor: string;
    totalRefundedMinor: string;
    catalogChecksum: string;
    importedCatalogChecksum: string;
    catalogChecksumMatch: boolean;
    historyChecksum: string;
    importedHistoryChecksum: string;
    historyChecksumMatch: boolean;
    errorCount: number;
    silentDrops: number;
    passed: boolean;
  };
  compatibility: CompatibilityDiff;
};

const DEFAULT_API_URL = "http://127.0.0.1:4318";
const DEFAULT_ORG_ID = "00000000-0000-4000-8000-000000000001";
const DEFAULT_SKUS = 10_000;
const DEFAULT_ORDERS = 1_000;
const DEFAULT_BATCH_SIZE = 250;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_SEED = 20261001;
const DEFAULT_CURRENCY = "CAD";
const MAX_CANONICAL_NDJSON_BATCH = 1_000;
const MAX_METAFIELDS_PER_BATCH = 25;
const MAX_VERIFIABLE_COLLECTION_PRODUCTS = 500;
const FIVE_MINUTES_MS = 300_000;

const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "ISK",
  "JPY",
  "KMF",
  "KRW",
  "PYG",
  "RWF",
  "UGX",
  "UYI",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

export function currencyFractionDigits(currency: string): number {
  return ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? 0 : 2;
}

const CATALOG_HEADERS = [
  "Handle",
  "Title",
  "Body (HTML)",
  "Vendor",
  "Type",
  "Tags",
  "Status",
  "Collection",
  "Option1 Name",
  "Option1 Value",
  "Option2 Name",
  "Option2 Value",
  "Option3 Name",
  "Option3 Value",
  "Variant SKU",
  "Variant Grams",
  "Variant Inventory Tracker",
  "Variant Inventory Qty",
  "Variant Inventory Policy",
  "Variant Price",
  "Variant Compare At Price",
  "Variant Requires Shipping",
  "Variant Taxable",
  "Variant Barcode",
  "Variant Tax Code",
  "SEO Title",
  "SEO Description",
  "Material (product.metafields.custom.material)",
  "Image Src",
  "Variant Image",
  "Variant Fulfillment Service",
  "Theme Liquid Template Suffix",
  "POS Location Register ID",
  "Legacy Flow Automation Tag",
  "B2B Company Catalog Price",
  "Shop Pay Installments Eligible",
  "Embedded App Bridge Block ID",
] as const;

type FieldSpec = {
  field: string;
  scope: FieldCompatibilityEntry["scope"];
  status: FieldSupportStatus;
  action: string;
};

const FIELD_COMPATIBILITY_SPECS: readonly FieldSpec[] = [
  { field: "Handle", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Title", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Body (HTML)", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import (sanitized HTML)" },
  { field: "Vendor", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Type", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Tags", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Collection", scope: "catalog_csv", status: "supported", action: "Maps to collection memberships" },
  { field: "Option1 Name", scope: "catalog_csv", status: "supported", action: "Direct 1:1 variant option" },
  { field: "Option1 Value", scope: "catalog_csv", status: "supported", action: "Direct 1:1 variant option" },
  { field: "Option2 Name", scope: "catalog_csv", status: "supported", action: "Direct 1:1 variant option" },
  { field: "Option2 Value", scope: "catalog_csv", status: "supported", action: "Direct 1:1 variant option" },
  { field: "Option3 Name", scope: "catalog_csv", status: "supported", action: "Direct 1:1 variant option" },
  { field: "Option3 Value", scope: "catalog_csv", status: "supported", action: "Direct 1:1 variant option" },
  { field: "Variant SKU", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Variant Grams", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Variant Inventory Tracker", scope: "catalog_csv", status: "supported", action: "Direct 1:1 inventoryTracked flag" },
  { field: "Variant Inventory Qty", scope: "catalog_csv", status: "supported", action: "Direct 1:1 on-hand stock" },
  { field: "Variant Inventory Policy", scope: "catalog_csv", status: "supported", action: "Direct 1:1 deny or continue policy" },
  { field: "Variant Price", scope: "catalog_csv", status: "supported", action: "Exact integer minor-unit parse" },
  { field: "Variant Compare At Price", scope: "catalog_csv", status: "supported", action: "Exact integer minor-unit parse" },
  { field: "Variant Requires Shipping", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Variant Taxable", scope: "catalog_csv", status: "supported", action: "Direct 1:1 taxable flag (Stripe Tax txcd_00000000 when false)" },
  { field: "Variant Barcode", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Variant Tax Code", scope: "catalog_csv", status: "supported", action: "Direct 1:1 product taxCode" },
  { field: "SEO Title", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "SEO Description", scope: "catalog_csv", status: "supported", action: "Direct 1:1 import" },
  { field: "Material (product.metafields.custom.material)", scope: "catalog_csv", status: "supported", action: "Direct 1:1 product metafield" },
  { field: "Customer Identity & Marketing Consent (archway.migration.v1)", scope: "customers", status: "supported", action: "Silent canonical NDJSON import with watermark protection" },
  { field: "Historical Orders, Line Items & Refunds (archway.migration.v1)", scope: "orders", status: "supported", action: "Silent canonical NDJSON import (zero webhooks or buyer email)" },
  { field: "Status", scope: "catalog_csv", status: "conditional", action: "Imported safely as draft in live rehearsal; publish active products after cutover validation" },
  { field: "Image Src", scope: "catalog_csv", status: "conditional", action: "Copy product images to your media host or allowlist origin in ARCHWAY_MEDIA_ORIGINS" },
  { field: "Variant Image", scope: "catalog_csv", status: "conditional", action: "Copy variant images to your media host or allowlist origin in ARCHWAY_MEDIA_ORIGINS" },
  { field: "Variant Fulfillment Service", scope: "catalog_csv", status: "conditional", action: "Manual rows map directly; reconnect third-party 3PL fulfillment services for non-manual rows" },
  { field: "Customer Password Hash", scope: "customers", status: "conditional", action: "Passwords never transfer from Shopify; send passwordless OTP invites via POST /customers/:id/send-invite" },
  { field: "Subscription Payment Token", scope: "customers", status: "conditional", action: "Arrange PCI-compliant provider token transfer with Stripe or keep existing subscriptions on Shopify until end" },
  { field: "Theme Liquid Template Suffix", scope: "catalog_csv", status: "unsupported", action: "Liquid themes are outside scope; port templates with archway shopify migrate-theme (Hydrogen, Astro, Next.js)" },
  { field: "POS Location Register ID", scope: "catalog_csv", status: "unsupported", action: "Shopify POS is a Phase 2 roadmap item" },
  { field: "Legacy Flow Automation Tag", scope: "catalog_csv", status: "unsupported", action: "Shopify Flow automation is a Phase 2 roadmap item; replace with webhooks or Archway modules" },
  { field: "B2B Company Catalog Price", scope: "catalog_csv", status: "unsupported", action: "B2B Companies and company catalogs are Phase 2 roadmap items" },
  { field: "Shop Pay Installments Eligible", scope: "catalog_csv", status: "unsupported", action: "Integrated Shop Pay sessions are not supported; checkout routes through Archway hosted checkout" },
  { field: "Embedded App Bridge Block ID", scope: "catalog_csv", status: "unsupported", action: "Embedded App Bridge iframes are outside scope; migrate UI extensions to archway.app.v1 blocks" },
  { field: "Order POS Register Metadata", scope: "orders", status: "unsupported", action: "Shopify POS channel attribution is outside Phase 1 scope" },
  { field: "Order Shop Pay Session Token", scope: "orders", status: "unsupported", action: "Shop Pay checkout tokens do not transfer; historical order totals still reconcile in full" },
];

const BASE_COLLECTIONS = [
  "Trail Gear",
  "Coffee & Camp",
  "Cold Weather",
  "Hydration",
  "Packable Layers",
  "Field Kitchen",
  "Lighting & Power",
  "Navigation Tools",
];

const VENDORS = [
  "Northline Outfitters",
  "Cascadia Mill",
  "Alpine Foundry",
  "Solstice Goods",
  "Harbor & Pine",
  "Atelier Nord",
];

const PRODUCT_TYPES = [
  "Drinkware",
  "Outerwear",
  "Packs",
  "Camp Kitchen",
  "Accessories",
  "Footwear",
];

const MATERIALS = [
  "Enamel steel",
  "Merino wool",
  "Recycled ripstop",
  "Borosilicate glass",
  "Anodized aluminum",
  "Waxed canvas",
];

const UTF8_PREFIXES = [
  "Café",
  "Zürich",
  "Kōji",
  "São Paulo",
  "Montréal",
  "Fjörd",
];

const ASCII_NOUNS = [
  "Trail Mug",
  "Field Jacket",
  "Daypack",
  "Pour-Over Kettle",
  "Insulated Flask",
  "Camp Lantern",
  "Merino Beanie",
  "Thermal Bowl",
  "Storm Shell",
  "Dry Sack",
];

const SIZES = ["XS", "S", "M", "L", "XL"];
const COLORS = ["Pine", "Sand", "Slate", "Crème", "Ochre", "Cobalt"];
const ASCII_COLORS = ["Pine", "Sand", "Slate", "Ochre", "Cobalt"] as const;
const FINISHES = ["Matte", "Brushed", "Glazed"];

const CUSTOMER_FIRST_NAMES = [
  "Maya",
  "Omar",
  "Søren",
  "Renée",
  "Kōji",
  "Inês",
  "Chloé",
  "Łukasz",
  "Priya",
  "Devon",
];

const CUSTOMER_LAST_NAMES = [
  "Lin",
  "Patel",
  "Lindqvist",
  "Gagnon",
  "Sato",
  "Almeida",
  "Tremblay",
  "Nowak",
  "Kaur",
  "Brooks",
];

/** Deterministic Mulberry32 PRNG returning values in [0, 1). */
export function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

export function collectionHandleOf(title: string): string {
  return title.trim().toLowerCase().replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
}

export function formatMinorDecimal(minor: number, currency: string): string {
  const digits = currencyFractionDigits(currency);
  const negative = minor < 0;
  const abs = Math.abs(minor);
  if (digits === 0) {
    return `${negative ? "-" : ""}${abs}`;
  }
  const scale = 10 ** digits;
  const whole = Math.floor(abs / scale);
  const frac = String(abs % scale).padStart(digits, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

export function parseExactMinor(raw: string, currency: string, fieldLabel: string): number {
  const trimmed = raw.trim();
  const digits = currencyFractionDigits(currency);
  if (digits === 0) {
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Expected a whole ${currency} amount without decimals for ${fieldLabel}, got ${JSON.stringify(raw)}`);
    }
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Amount out of safe integer range for ${fieldLabel}: ${trimmed}`);
    }
    return value;
  }
  if (!/^\d+\.\d{2}$/.test(trimmed)) {
    throw new Error(`Expected a two-decimal ${currency} amount for ${fieldLabel}, got ${JSON.stringify(raw)}`);
  }
  const value = Number(trimmed.replace(".", ""));
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Amount out of safe integer range for ${fieldLabel}: ${trimmed}`);
  }
  return value;
}

function parseWholeQty(raw: string, fieldLabel: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Expected non-negative whole integer for ${fieldLabel}, got ${JSON.stringify(raw)}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Integer out of safe range for ${fieldLabel}: ${trimmed}`);
  }
  return value;
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function normalizeHttpUrl(raw: string): string {
  const parsed = URL.parse(raw.trim());
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    throw new Error(`Invalid HTTP(S) --api-url: ${JSON.stringify(raw)}`);
  }
  return parsed.href.replace(/\/+$/, "");
}

export function computeLatencySummary(samples: readonly number[]): LatencySummary {
  if (!samples.length) {
    return { batchCount: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p: number): number => {
    const rank = Math.ceil((p / 100) * sorted.length) - 1;
    const index = Math.min(sorted.length - 1, Math.max(0, rank));
    return sorted[index]!;
  };
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    batchCount: sorted.length,
    minMs: roundMs(sorted[0]!),
    p50Ms: roundMs(percentile(50)),
    p95Ms: roundMs(percentile(95)),
    maxMs: roundMs(sorted[sorted.length - 1]!),
    meanMs: roundMs(sum / sorted.length),
  };
}

export function resolveOptions(input: Partial<BenchmarkOptions> = {}): ResolvedBenchmarkOptions {
  const skus = input.skus ?? DEFAULT_SKUS;
  const orders = input.orders ?? DEFAULT_ORDERS;
  const batchSize = input.batchSize ?? DEFAULT_BATCH_SIZE;
  const concurrency = input.concurrency ?? DEFAULT_CONCURRENCY;
  const seed = input.seed ?? DEFAULT_SEED;
  const currency = (input.currency ?? DEFAULT_CURRENCY).trim().toUpperCase();
  const mode = input.mode ?? "dry-run";
  const format = input.format ?? "markdown";
  const apiUrl = normalizeHttpUrl(input.apiUrl ?? process.env.ARCHWAY_API_URL ?? DEFAULT_API_URL);
  const orgId = (input.orgId ?? process.env.ARCHWAY_ORG_ID ?? DEFAULT_ORG_ID).trim();

  if (!Number.isInteger(skus) || skus < 1 || skus > 250_000) {
    throw new Error(`--skus must be an integer between 1 and 250000, got ${skus}`);
  }
  if (!Number.isInteger(orders) || orders < 0 || orders > 250_000) {
    throw new Error(`--orders must be an integer between 0 and 250000, got ${orders}`);
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_CANONICAL_NDJSON_BATCH) {
    throw new Error(`--batch-size must be an integer between 1 and ${MAX_CANONICAL_NDJSON_BATCH}, got ${batchSize}`);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error(`--concurrency must be an integer between 1 and 32, got ${concurrency}`);
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error(`--seed must be an unsigned 32-bit integer, got ${seed}`);
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new Error(`--currency must be a 3-letter ISO currency code, got ${JSON.stringify(currency)}`);
  }
  if (mode !== "dry-run" && mode !== "live") {
    throw new Error(`--mode must be "dry-run" or "live", got ${JSON.stringify(mode)}`);
  }
  if (format !== "markdown" && format !== "json") {
    throw new Error(`--format must be "markdown" or "json", got ${JSON.stringify(format)}`);
  }
  if (!orgId) {
    throw new Error("--org-id must not be empty");
  }

  const defaultCustomers = orders === 0 ? 0 : Math.max(1, Math.min(orders, Math.ceil(orders / 2)));
  const customers = input.customers ?? defaultCustomers;
  if (!Number.isInteger(customers) || customers < 0 || customers > 250_000) {
    throw new Error(`--customers must be an integer between 0 and 250000, got ${customers}`);
  }
  if (orders > 0 && customers === 0) {
    throw new Error("--customers must be at least 1 when --orders is greater than 0");
  }

  const defaultCollections = Math.min(50, Math.max(4, Math.ceil(skus / 250)));
  const collections = input.collections ?? defaultCollections;
  if (!Number.isInteger(collections) || collections < 1 || collections > 200) {
    throw new Error(`--collections must be an integer between 1 and 200, got ${collections}`);
  }

  const ownerKey = input.ownerKey ?? process.env.ARCHWAY_OWNER_KEY ?? process.env.ARCHWAY_ADMIN_KEY ?? process.env.ARCHWAY_ADMIN_TOKEN;
  return {
    skus,
    orders,
    customers,
    collections,
    batchSize,
    concurrency,
    seed,
    currency,
    mode,
    format,
    apiUrl,
    orgId,
    ...(ownerKey ? { ownerKey } : {}),
  };
}

type CatalogDigestInput = {
  handle: string;
  title: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  tags: readonly string[];
  collection: string;
  taxCode: string;
  seoTitle: string;
  seoDescription: string;
  material: string;
  sku: string;
  options: readonly { name: string; value: string }[];
  priceMinor: number;
  compareAtMinor: number | null;
  inventoryTracked: boolean;
  inventoryQty: number;
  inventoryPolicy: "deny" | "continue";
  taxable: boolean;
  requiresShipping: boolean;
  weightGrams: number;
  barcode: string;
};

function catalogDigestLine(entry: CatalogDigestInput): string {
  return `${JSON.stringify([
    entry.handle,
    entry.title,
    entry.descriptionHtml,
    entry.vendor,
    entry.productType,
    entry.tags,
    entry.collection,
    entry.taxCode,
    entry.seoTitle,
    entry.seoDescription,
    entry.material,
    entry.sku,
    entry.options.map((opt) => [opt.name, opt.value]),
    entry.priceMinor,
    entry.compareAtMinor,
    entry.inventoryTracked,
    entry.inventoryQty,
    entry.inventoryPolicy,
    entry.taxable,
    entry.requiresShipping,
    entry.weightGrams,
    entry.barcode,
  ])}\n`;
}

function customerHistoryDigestLine(
  email: string,
  firstName: string,
  lastName: string,
  acceptsMarketing: boolean,
): string {
  return `${JSON.stringify(["customer", email.toLowerCase(), firstName, lastName, acceptsMarketing])}\n`;
}

type OrderLineDigest = {
  sku: string;
  quantity: number;
  unitPriceMinor: string;
  discountMinor: string;
};

type RefundLineDigest = {
  sku: string;
  quantity: number;
  subtotalMinor: string;
  taxMinor: string;
  restockType: string;
};

type OrderRefundDigest = {
  amountMinor: string;
  lineItems: readonly RefundLineDigest[];
};

type OrderHistoryDigestInput = {
  externalId: string;
  customerEmail: string;
  currency: string;
  subtotalMinor: string;
  discountMinor: string;
  shippingMinor: string;
  taxMinor: string;
  totalMinor: string;
  refundedMinor: string;
  lines: readonly OrderLineDigest[];
  refunds: readonly OrderRefundDigest[];
};

function sortByJson<T>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

function orderHistoryDigestLine(entry: OrderHistoryDigestInput): string {
  const canonicalLines = sortByJson(
    entry.lines.map((line) => [line.sku, line.quantity, line.unitPriceMinor, line.discountMinor]),
  );
  const canonicalRefunds = sortByJson(
    entry.refunds.map((refund) => [
      refund.amountMinor,
      sortByJson(
        refund.lineItems.map((rl) => [rl.sku, rl.quantity, rl.subtotalMinor, rl.taxMinor, rl.restockType]),
      ),
    ]),
  );
  return `${JSON.stringify([
    "order",
    entry.externalId,
    entry.customerEmail.toLowerCase(),
    entry.currency.toUpperCase(),
    entry.subtotalMinor,
    entry.discountMinor,
    entry.shippingMinor,
    entry.taxMinor,
    entry.totalMinor,
    entry.refundedMinor,
    canonicalLines,
    canonicalRefunds,
  ])}\n`;
}

function canonicalOrderDigestFromNdjson(parsed: Record<string, unknown>): {
  digestInput: OrderHistoryDigestInput;
  refundCount: number;
  refundedSum: number;
  error?: string;
} {
  const externalId = String(parsed.external_id ?? "");
  const customerEmail = String(parsed.email ?? "").trim().toLowerCase();
  const orderCurrency = String(parsed.currency ?? "").toUpperCase();
  const subtotal = Number(parsed.subtotal_minor ?? 0);
  const tax = Number(parsed.tax_minor ?? 0);
  const shipping = Number(parsed.shipping_minor ?? 0);
  const discount = Number(parsed.discount_minor ?? 0);
  const total = Number(parsed.total_minor ?? 0);
  if (!customerEmail.includes("@")) {
    return {
      digestInput: {
        externalId,
        customerEmail,
        currency: orderCurrency,
        subtotalMinor: String(subtotal),
        discountMinor: String(discount),
        shippingMinor: String(shipping),
        taxMinor: String(tax),
        totalMinor: String(total),
        refundedMinor: "0",
        lines: [],
        refunds: [],
      },
      refundCount: 0,
      refundedSum: 0,
      error: `missing customer email on order ${externalId}`,
    };
  }
  const payload = parsed.payload_json as {
    line_items?: { id?: string; sku?: string; quantity?: number; price_minor?: number; discount_minor?: number }[];
    refunds?: {
      amount_minor?: number;
      refund_line_items?: {
        line_item_id?: string;
        quantity?: number;
        subtotal_minor?: number;
        tax_minor?: number;
        restock_type?: string;
      }[];
    }[];
  } | null;

  const rawLines = Array.isArray(payload?.line_items) ? payload.line_items : [];
  const lineSkuById = new Map<string, string>();
  const lines: OrderLineDigest[] = [];
  for (const line of rawLines) {
    const lineId = String(line.id ?? "");
    const sku = String(line.sku ?? "");
    const quantity = Number(line.quantity ?? 0);
    const priceMinor = Number(line.price_minor ?? 0);
    const lineDiscountMinor = Number(line.discount_minor ?? 0);
    if (!Number.isInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(priceMinor) || priceMinor < 0 || !Number.isSafeInteger(lineDiscountMinor) || lineDiscountMinor < 0) {
      return {
        digestInput: {
          externalId,
          customerEmail,
          currency: orderCurrency,
          subtotalMinor: String(subtotal),
          discountMinor: String(discount),
          shippingMinor: String(shipping),
          taxMinor: String(tax),
          totalMinor: String(total),
          refundedMinor: "0",
          lines: [],
          refunds: [],
        },
        refundCount: 0,
        refundedSum: 0,
        error: `invalid line item on order ${externalId}`,
      };
    }
    if (lineId) lineSkuById.set(lineId, sku);
    lines.push({
      sku,
      quantity,
      unitPriceMinor: String(priceMinor),
      discountMinor: String(lineDiscountMinor),
    });
  }

  const rawRefunds = Array.isArray(payload?.refunds) ? payload.refunds : [];
  const refunds: OrderRefundDigest[] = [];
  let refundedSum = 0;
  for (const refund of rawRefunds) {
    const amount = Number(refund.amount_minor ?? 0);
    if (!Number.isSafeInteger(amount) || amount < 0) {
      return {
        digestInput: {
          externalId,
          customerEmail,
          currency: orderCurrency,
          subtotalMinor: String(subtotal),
          discountMinor: String(discount),
          shippingMinor: String(shipping),
          taxMinor: String(tax),
          totalMinor: String(total),
          refundedMinor: "0",
          lines,
          refunds: [],
        },
        refundCount: 0,
        refundedSum: 0,
        error: `invalid refund amount on order ${externalId}`,
      };
    }
    refundedSum += amount;
    const rawRefundLines = Array.isArray(refund.refund_line_items) ? refund.refund_line_items : [];
    const refundLineDigests: RefundLineDigest[] = [];
    for (const rl of rawRefundLines) {
      const refLineId = String(rl.line_item_id ?? "");
      const sku = lineSkuById.get(refLineId);
      const quantity = Number(rl.quantity ?? 0);
      const rlSubtotal = Number(rl.subtotal_minor ?? 0);
      const rlTax = Number(rl.tax_minor ?? 0);
      const restockType = String(rl.restock_type ?? "NO_RESTOCK").toUpperCase();
      if (sku === undefined || !Number.isInteger(quantity) || quantity < 0 || !Number.isSafeInteger(rlSubtotal) || rlSubtotal < 0 || !Number.isSafeInteger(rlTax) || rlTax < 0) {
        return {
          digestInput: {
            externalId,
            customerEmail,
            currency: orderCurrency,
            subtotalMinor: String(subtotal),
            discountMinor: String(discount),
            shippingMinor: String(shipping),
            taxMinor: String(tax),
            totalMinor: String(total),
            refundedMinor: String(refundedSum),
            lines,
            refunds: [],
          },
          refundCount: 0,
          refundedSum: 0,
          error: `invalid refund line item on order ${externalId}`,
        };
      }
      refundLineDigests.push({
        sku,
        quantity,
        subtotalMinor: String(rlSubtotal),
        taxMinor: String(rlTax),
        restockType,
      });
    }
    refunds.push({
      amountMinor: String(amount),
      lineItems: refundLineDigests,
    });
  }

  return {
    digestInput: {
      externalId,
      customerEmail,
      currency: orderCurrency,
      subtotalMinor: String(subtotal),
      discountMinor: String(discount),
      shippingMinor: String(shipping),
      taxMinor: String(tax),
      totalMinor: String(total),
      refundedMinor: String(refundedSum),
      lines,
      refunds,
    },
    refundCount: rawRefunds.length,
    refundedSum,
  };
}

/** Generate a deterministic Shopify-format Products CSV and canonical archway.migration.v1 NDJSON dataset. */
export function generateShopifyDataset(rawOptions: Partial<BenchmarkOptions> = {}): GeneratedDataset {
  const options = resolveOptions(rawOptions);
  const rng = createPrng(options.seed);

  const collectionNames: string[] = [];
  for (let i = 0; i < options.collections; i++) {
    collectionNames.push(BASE_COLLECTIONS[i] ?? `Seasonal Drop ${String(i + 1).padStart(2, "0")}`);
  }

  const csvLines: string[] = [csvLine(CATALOG_HEADERS)];
  const catalogHash = createHash("sha256");
  const seenCollections = new Set<string>();
  const skuCatalog: { sku: string; title: string; priceMinor: number }[] = [];

  let productIndex = 0;
  let emittedSkus = 0;
  let totalInventoryUnits = 0;
  let totalCatalogValueMinor = 0n;
  let utf8Products = 0;
  let multiOptionProducts = 0;
  let zeroInventorySkus = 0;
  let nonTaxableSkus = 0;

  const sourceFieldHits: Record<string, number> = {
    "Customer Password Hash": options.customers,
    "Subscription Payment Token": 0,
    "Order POS Register Metadata": 0,
    "Order Shop Pay Session Token": 0,
  };

  while (emittedSkus < options.skus) {
    productIndex++;
    const remaining = options.skus - emittedSkus;
    const isUtf8 = productIndex % 5 === 1;
    if (isUtf8) utf8Products++;

    const optionArity = remaining === 1 ? 1 : productIndex % 3 === 0 ? 3 : productIndex % 2 === 0 ? 2 : 1;
    const desiredVariants = optionArity === 1 ? randInt(rng, 1, 2) : optionArity === 2 ? randInt(rng, 2, 4) : randInt(rng, 3, 6);
    const variantCount = Math.min(remaining, desiredVariants);
    if (optionArity >= 2 && variantCount >= 2) multiOptionProducts++;

    const handle = `bench-prod-${String(productIndex).padStart(5, "0")}`;
    const noun = pick(rng, ASCII_NOUNS);
    const title = isUtf8
      ? `${pick(rng, UTF8_PREFIXES)} ${noun}, Series ${productIndex}`
      : `${noun} ${productIndex}`;
    const descriptionHtml = isUtf8
      ? `<p>${title} - "field-tested", built for four seasons.</p>`
      : `<p>${title}, "field-tested" for daily carry.</p>`;
    const vendor = pick(rng, VENDORS);
    const productType = pick(rng, PRODUCT_TYPES);
    const collection = collectionNames[(productIndex - 1) % collectionNames.length]!;
    seenCollections.add(collection);
    const material = pick(rng, MATERIALS);
    const tagList = [
      "bench-migration",
      productType.toLowerCase().replace(/\s+/g, "-"),
      ...(isUtf8 ? ["édition-spéciale"] : ["core"]),
    ];
    const tags = tagList.join(", ");
    const status = productIndex % 10 === 0 ? "draft" : "active";
    const basePriceMinor = randInt(rng, 850, 24_900);
    const taxCode = productIndex % 7 === 0 ? "txcd_00000000" : "txcd_99999999";
    const seoTitle = `${title} | Archway Bench`;
    const seoDescription = `Shop ${title} in ${collection}.`;

    const tuples: [string, string, string][] = [];
    for (let v = 0; v < variantCount; v++) {
      const size = SIZES[v % SIZES.length]!;
      const color = isUtf8
        ? COLORS[(v + 3) % COLORS.length]!
        : ASCII_COLORS[Math.floor(v / SIZES.length) % ASCII_COLORS.length]!;
      const finish = FINISHES[v % FINISHES.length]!;
      tuples.push([size, color, finish]);
    }

    for (let v = 0; v < variantCount; v++) {
      emittedSkus++;
      const sku = `SKU-${String(emittedSkus).padStart(6, "0")}`;
      const priceMinor = basePriceMinor + v * 150;
      const compareAtMinor = v % 3 === 0 ? priceMinor + 500 : null;
      const isZeroInventory = emittedSkus % 8 === 0;
      const inventoryQty = isZeroInventory ? 0 : randInt(rng, 1, 140);
      if (isZeroInventory) zeroInventorySkus++;
      const inventoryPolicy = isZeroInventory && emittedSkus % 16 === 0 ? "continue" : "deny";
      const taxable = emittedSkus % 7 !== 0;
      if (!taxable) nonTaxableSkus++;
      const weightGrams = randInt(rng, 120, 2400);
      const barcode = `070000${String(emittedSkus).padStart(6, "0")}`;
      const [opt1Val, opt2Val, opt3Val] = tuples[v]!;

      const isFirstRow = v === 0;
      const liquidSuffix = isFirstRow && productIndex % 4 === 0 ? "product.custom-lookbook" : "";
      const posRegisterId = emittedSkus % 6 === 0 ? `pos-reg-${(emittedSkus % 12) + 1}` : "";
      const flowTag = isFirstRow && productIndex % 7 === 0 ? "flow:vip-auto-tag" : "";
      const b2bPrice = emittedSkus % 10 === 0
        ? formatMinorDecimal(Math.max(100, priceMinor - 250), options.currency)
        : "";
      const shopPayFlag = emittedSkus % 3 === 0 ? "TRUE" : "";
      const appBridgeBlock = isFirstRow && productIndex % 8 === 0 ? `app-bridge-block-${productIndex}` : "";
      const fulfillmentService = emittedSkus % 5 === 0 ? "third-party-3pl" : "manual";
      const imageSrc = isFirstRow ? `https://media.bench.example/products/${handle}.jpg` : "";
      const variantImg = v % 2 === 0 ? `https://media.bench.example/variants/${sku.toLowerCase()}.jpg` : "";

      csvLines.push(csvLine([
        handle,
        isFirstRow ? title : "",
        isFirstRow ? descriptionHtml : "",
        isFirstRow ? vendor : "",
        isFirstRow ? productType : "",
        isFirstRow ? tags : "",
        isFirstRow ? status : "",
        isFirstRow ? collection : "",
        isFirstRow ? "Size" : "",
        opt1Val,
        optionArity >= 2 && isFirstRow ? "Color" : "",
        optionArity >= 2 ? opt2Val : "",
        optionArity >= 3 && isFirstRow ? "Finish" : "",
        optionArity >= 3 ? opt3Val : "",
        sku,
        weightGrams,
        "shopify",
        inventoryQty,
        inventoryPolicy,
        formatMinorDecimal(priceMinor, options.currency),
        compareAtMinor !== null ? formatMinorDecimal(compareAtMinor, options.currency) : "",
        "TRUE",
        taxable ? "TRUE" : "FALSE",
        barcode,
        isFirstRow ? taxCode : "",
        isFirstRow ? seoTitle : "",
        isFirstRow ? seoDescription : "",
        isFirstRow ? material : "",
        imageSrc,
        variantImg,
        fulfillmentService,
        liquidSuffix,
        posRegisterId,
        flowTag,
        b2bPrice,
        shopPayFlag,
        appBridgeBlock,
      ]));

      totalInventoryUnits += inventoryQty;
      totalCatalogValueMinor += BigInt(priceMinor);
      const variantOptions: { name: string; value: string }[] = [{ name: "Size", value: opt1Val }];
      if (optionArity >= 2) variantOptions.push({ name: "Color", value: opt2Val });
      if (optionArity >= 3) variantOptions.push({ name: "Finish", value: opt3Val });
      catalogHash.update(catalogDigestLine({
        handle,
        title,
        descriptionHtml,
        vendor,
        productType,
        tags: tagList,
        collection,
        taxCode,
        seoTitle,
        seoDescription,
        material,
        sku,
        options: variantOptions,
        priceMinor,
        compareAtMinor,
        inventoryTracked: true,
        inventoryQty,
        inventoryPolicy,
        taxable,
        requiresShipping: true,
        weightGrams,
        barcode,
      }));
      skuCatalog.push({ sku, title, priceMinor });
    }
  }

  type SynthCustomer = {
    externalId: string;
    email: string;
    firstName: string;
    lastName: string;
    ordersCount: number;
    totalSpentMinor: bigint;
    createdAt: string;
    updatedAt: string;
  };

  const customerList: SynthCustomer[] = [];
  for (let c = 1; c <= options.customers; c++) {
    const firstName = CUSTOMER_FIRST_NAMES[(c - 1) % CUSTOMER_FIRST_NAMES.length]!;
    const lastName = CUSTOMER_LAST_NAMES[Math.floor((c - 1) / CUSTOMER_FIRST_NAMES.length) % CUSTOMER_LAST_NAMES.length]!;
    const email = `customer-${String(c).padStart(5, "0")}@bench.example`;
    const day = String(((c - 1) % 28) + 1).padStart(2, "0");
    const ts = `2025-01-${day}T10:00:00Z`;
    if (c % 7 === 0) sourceFieldHits["Subscription Payment Token"]!++;
    customerList.push({
      externalId: String(5_000_000 + c),
      email,
      firstName,
      lastName,
      ordersCount: 0,
      totalSpentMinor: 0n,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  type SynthOrderLine = {
    id: string;
    title: string;
    sku: string;
    quantity: number;
    price_minor: number;
    discount_minor: number;
  };

  const orderRecords: { record: Record<string, unknown>; digestInput: OrderHistoryDigestInput }[] = [];
  let expectedRefunds = 0;
  let partiallyRefundedOrders = 0;
  let fullyRefundedOrders = 0;
  let expectedOrdersTotalMinor = 0n;
  let expectedRefundedTotalMinor = 0n;

  for (let o = 1; o <= options.orders; o++) {
    const customer = customerList[(o - 1) % customerList.length]!;
    const lineCount = randInt(rng, 1, Math.min(3, skuCatalog.length));
    const lineItems: SynthOrderLine[] = [];
    let subtotalMinor = 0;

    for (let li = 0; li < lineCount; li++) {
      const picked = skuCatalog[Math.floor(rng() * skuCatalog.length)]!;
      const quantity = randInt(rng, 1, 2);
      subtotalMinor += picked.priceMinor * quantity;
      lineItems.push({
        id: String(8_000_000 + o * 10 + li),
        title: picked.title,
        sku: picked.sku,
        quantity,
        price_minor: picked.priceMinor,
        discount_minor: 0,
      });
    }

    const firstLineGross = lineItems[0]!.price_minor * lineItems[0]!.quantity;
    const discountMinor = o % 5 === 0 ? Math.min(500, Math.floor(firstLineGross / 2)) : 0;
    lineItems[0]!.discount_minor = discountMinor;

    const shippingMinor = o % 4 === 0 ? 0 : 950;
    const taxableBase = subtotalMinor - discountMinor;
    const taxMinor = Math.floor((taxableBase * 5) / 100);
    const totalMinor = subtotalMinor - discountMinor + shippingMinor + taxMinor;

    const externalId = String(7_000_000 + o);
    const orderNumber = 10_000 + o;
    const day = String(((o - 1) % 28) + 1).padStart(2, "0");
    const processedAt = `2025-03-${day}T12:15:00Z`;
    const updatedAt = `2025-03-${day}T14:30:00Z`;

    let financialStatus: "PAID" | "PARTIALLY_REFUNDED" | "REFUNDED" = "PAID";
    let fulfillmentStatus: "FULFILLED" | "UNFULFILLED" = "FULFILLED";
    const refunds: Record<string, unknown>[] = [];
    const refundDigests: OrderRefundDigest[] = [];
    let orderRefundedMinor = 0;

    if (o % 12 === 0) {
      financialStatus = "REFUNDED";
      fulfillmentStatus = "UNFULFILLED";
      fullyRefundedOrders++;
      expectedRefunds++;
      orderRefundedMinor = totalMinor;
      expectedRefundedTotalMinor += BigInt(totalMinor);
      const refundLines = lineItems.map((line) => ({
        line_item_id: line.id,
        quantity: line.quantity,
        restock_type: "CANCEL",
        subtotal_minor: line.price_minor * line.quantity - line.discount_minor,
        tax_minor: 0,
      }));
      refunds.push({
        id: String(9_000_000 + o),
        created_at: updatedAt,
        note: "Benchmark full cancellation refund",
        amount_minor: totalMinor,
        refund_line_items: refundLines,
      });
      refundDigests.push({
        amountMinor: String(totalMinor),
        lineItems: lineItems.map((line) => ({
          sku: line.sku,
          quantity: line.quantity,
          subtotalMinor: String(line.price_minor * line.quantity - line.discount_minor),
          taxMinor: "0",
          restockType: "CANCEL",
        })),
      });
    } else if (o % 8 === 0) {
      financialStatus = "PARTIALLY_REFUNDED";
      fulfillmentStatus = "FULFILLED";
      partiallyRefundedOrders++;
      expectedRefunds++;
      const firstLine = lineItems[0]!;
      const firstLineNet = firstLine.price_minor * firstLine.quantity - firstLine.discount_minor;
      const refundMinor = Math.min(totalMinor, Math.floor(firstLineNet / firstLine.quantity));
      orderRefundedMinor = refundMinor;
      expectedRefundedTotalMinor += BigInt(refundMinor);
      refunds.push({
        id: String(9_000_000 + o),
        created_at: updatedAt,
        note: "Benchmark partial unit return",
        amount_minor: refundMinor,
        refund_line_items: [
          {
            line_item_id: firstLine.id,
            quantity: 1,
            restock_type: "RETURN",
            subtotal_minor: refundMinor,
            tax_minor: 0,
          },
        ],
      });
      refundDigests.push({
        amountMinor: String(refundMinor),
        lineItems: [
          {
            sku: firstLine.sku,
            quantity: 1,
            subtotalMinor: String(refundMinor),
            taxMinor: "0",
            restockType: "RETURN",
          },
        ],
      });
    }

    if (o % 10 === 0) sourceFieldHits["Order POS Register Metadata"]!++;
    if (o % 6 === 0) sourceFieldHits["Order Shop Pay Session Token"]!++;

    customer.ordersCount++;
    customer.totalSpentMinor += BigInt(totalMinor);
    if (updatedAt > customer.updatedAt) customer.updatedAt = updatedAt;
    expectedOrdersTotalMinor += BigInt(totalMinor);

    orderRecords.push({
      digestInput: {
        externalId,
        customerEmail: customer.email.toLowerCase(),
        currency: options.currency,
        subtotalMinor: String(subtotalMinor),
        discountMinor: String(discountMinor),
        shippingMinor: String(shippingMinor),
        taxMinor: String(taxMinor),
        totalMinor: String(totalMinor),
        refundedMinor: String(orderRefundedMinor),
        lines: lineItems.map((line) => ({
          sku: line.sku,
          quantity: line.quantity,
          unitPriceMinor: String(line.price_minor),
          discountMinor: String(line.discount_minor),
        })),
        refunds: refundDigests,
      },
      record: {
        contract_version: "archway.migration.v1",
        entity_type: "order",
        source_system: "shopify",
        external_id: externalId,
        source_updated_at: updatedAt,
        source_created_at: processedAt,
        is_deleted: false,
        order_number: orderNumber,
        order_name: `#${orderNumber}`,
        customer_external_id: customer.externalId,
        email: customer.email,
        currency: options.currency,
        subtotal_minor: subtotalMinor,
        tax_minor: taxMinor,
        shipping_minor: shippingMinor,
        discount_minor: discountMinor,
        total_minor: totalMinor,
        financial_status: financialStatus,
        fulfillment_status: fulfillmentStatus,
        cancelled_at: null,
        closed_at: null,
        tags: "bench-migration",
        note: null,
        payload_json: {
          processed_at: processedAt,
          line_items: lineItems,
          refunds,
        },
      },
    });
  }

  const ndjsonLines: string[] = [];
  const historyHash = createHash("sha256");

  for (const customer of customerList) {
    const spentMinor = Number(customer.totalSpentMinor);
    const acceptsEmailMarketing = Number(customer.externalId) % 2 === 0;
    const record = {
      contract_version: "archway.migration.v1",
      entity_type: "customer",
      source_system: "shopify",
      external_id: customer.externalId,
      source_updated_at: customer.updatedAt,
      source_created_at: customer.createdAt,
      is_deleted: false,
      email: customer.email,
      phone: null,
      first_name: customer.firstName,
      last_name: customer.lastName,
      accepts_email_marketing: acceptsEmailMarketing,
      accepts_sms_marketing: false,
      orders_count: customer.ordersCount,
      total_spent_minor: spentMinor,
      currency: options.currency,
      tags: "bench-migration",
      default_address_json: {
        address1: `${(Number(customer.externalId) % 900) + 100} Portage Ave`,
        city: "Winnipeg",
        province_code: "MB",
        country_code: "CA",
        zip: "R3B 0Y4",
      },
      payload_json: { note: "Synthetic migration benchmark customer" },
    };
    ndjsonLines.push(JSON.stringify(record));
    historyHash.update(
      customerHistoryDigestLine(customer.email, customer.firstName, customer.lastName, acceptsEmailMarketing),
    );
  }

  for (const { record, digestInput } of orderRecords) {
    ndjsonLines.push(JSON.stringify(record));
    historyHash.update(orderHistoryDigestLine(digestInput));
  }

  return {
    options,
    catalogCsv: csvLines.join(""),
    canonicalNdjson: ndjsonLines.length ? `${ndjsonLines.join("\n")}\n` : "",
    expectedProducts: productIndex,
    expectedSkus: emittedSkus,
    expectedCollections: seenCollections.size,
    expectedCustomers: customerList.length,
    expectedOrders: orderRecords.length,
    expectedRefunds,
    expectedInventoryUnits: totalInventoryUnits,
    expectedCatalogValueMinor: String(totalCatalogValueMinor),
    expectedOrdersTotalMinor: String(expectedOrdersTotalMinor),
    expectedRefundedTotalMinor: String(expectedRefundedTotalMinor),
    catalogChecksum: catalogHash.digest("hex"),
    historyChecksum: historyHash.digest("hex"),
    edgeCases: {
      utf8Products,
      multiOptionProducts,
      zeroInventorySkus,
      nonTaxableSkus,
      partiallyRefundedOrders,
      fullyRefundedOrders,
    },
    sourceFieldHits,
  };
}

/** Parse and validate the generated Shopify CSV and canonical NDJSON, computing checksums and field compatibility diff. */
export function parseAndAuditDataset(dataset: GeneratedDataset): ParsedAudit {
  const { headers, records } = parseCsvRecords(dataset.catalogCsv);
  const currency = dataset.options.currency;
  const errors: string[] = [];
  const productsByHandle = new Map<string, BenchProduct>();
  const seenSkus = new Set<string>();
  const seenCollections = new Set<string>();
  const catalogHash = createHash("sha256");

  const headerSet = new Set(headers);
  const csvFieldHits = new Map<string, number>();
  for (const header of headers) csvFieldHits.set(header, 0);

  let parsedSkus = 0;
  let parsedInventoryUnits = 0;
  let parsedCatalogValueMinor = 0n;

  for (let i = 0; i < records.length; i++) {
    const row = records[i]!;
    for (const header of headers) {
      const value = row[header];
      if (value !== undefined && value.trim() !== "") {
        if (header === "Variant Fulfillment Service" && value.trim().toLowerCase() === "manual") {
          continue;
        }
        if (header === "Status" && value.trim().toLowerCase() === "draft") {
          continue;
        }
        csvFieldHits.set(header, (csvFieldHits.get(header) ?? 0) + 1);
      }
    }

    const handle = (row.Handle ?? "").trim().toLowerCase();
    const sku = (row["Variant SKU"] ?? "").trim();
    if (!handle || !sku) {
      errors.push(`catalog row ${i + 2}: missing Handle or Variant SKU`);
      continue;
    }
    if (seenSkus.has(sku)) {
      errors.push(`catalog row ${i + 2}: duplicate Variant SKU ${sku}`);
      continue;
    }
    seenSkus.add(sku);

    let product = productsByHandle.get(handle);
    if (!product) {
      const title = (row.Title ?? "").trim();
      if (!title) {
        errors.push(`catalog row ${i + 2}: first row for ${handle} has no Title`);
        continue;
      }
      const statusRaw = (row.Status ?? "").trim().toLowerCase();
      const status = statusRaw === "draft" ? "draft" : "active";
      const collection = (row.Collection ?? "").trim();
      if (collection) seenCollections.add(collection);
      product = {
        handle,
        title,
        descriptionHtml: row["Body (HTML)"] ?? "",
        vendor: (row.Vendor ?? "").trim(),
        productType: (row.Type ?? "").trim(),
        tags: (row.Tags ?? "").split(",").map((tag) => tag.trim()).filter(Boolean),
        status,
        collection,
        taxCode: (row["Variant Tax Code"] ?? "").trim(),
        seoTitle: (row["SEO Title"] ?? "").trim(),
        seoDescription: (row["SEO Description"] ?? "").trim(),
        material: (row["Material (product.metafields.custom.material)"] ?? "").trim(),
        variants: [],
      };
      productsByHandle.set(handle, product);
    }

    try {
      const priceMinor = parseExactMinor(row["Variant Price"] ?? "", currency, `${handle}/${sku} Variant Price`);
      const compareRaw = (row["Variant Compare At Price"] ?? "").trim();
      const compareAtMinor = compareRaw
        ? parseExactMinor(compareRaw, currency, `${handle}/${sku} Variant Compare At Price`)
        : null;
      const inventoryQty = parseWholeQty(row["Variant Inventory Qty"] ?? "", `${handle}/${sku} Variant Inventory Qty`);
      const weightGrams = parseWholeQty(row["Variant Grams"] ?? "0", `${handle}/${sku} Variant Grams`);
      const taxableRaw = (row["Variant Taxable"] ?? "").trim().toUpperCase();
      if (taxableRaw !== "TRUE" && taxableRaw !== "FALSE") {
        throw new Error(`Invalid Variant Taxable for ${handle}/${sku}: ${taxableRaw}`);
      }
      const taxable = taxableRaw === "TRUE";
      const requiresShipping = (row["Variant Requires Shipping"] ?? "TRUE").trim().toUpperCase() !== "FALSE";
      const inventoryTracked = (row["Variant Inventory Tracker"] ?? "").trim() !== "";
      const inventoryPolicy = (row["Variant Inventory Policy"] ?? "").trim().toLowerCase() === "continue" ? "continue" : "deny";

      const options: { name: string; value: string }[] = [];
      for (const n of [1, 2, 3]) {
        const name = (row[`Option${n} Name`] ?? "").trim() || product.variants[0]?.options[n - 1]?.name || "";
        const value = (row[`Option${n} Value`] ?? "").trim();
        if (name && value) options.push({ name, value });
      }
      if (!options.length) options.push({ name: "Title", value: "Default Title" });

      const barcode = (row["Variant Barcode"] ?? "").trim();
      product.variants.push({
        sku,
        priceMinor,
        compareAtMinor,
        inventoryTracked,
        inventoryQty,
        inventoryPolicy,
        taxable,
        requiresShipping,
        weightGrams,
        barcode,
        options,
      });

      parsedSkus++;
      parsedInventoryUnits += inventoryQty;
      parsedCatalogValueMinor += BigInt(priceMinor);
      catalogHash.update(catalogDigestLine({
        handle,
        title: product.title,
        descriptionHtml: product.descriptionHtml,
        vendor: product.vendor,
        productType: product.productType,
        tags: product.tags,
        collection: product.collection,
        taxCode: product.taxCode,
        seoTitle: product.seoTitle,
        seoDescription: product.seoDescription,
        material: product.material,
        sku,
        options,
        priceMinor,
        compareAtMinor,
        inventoryTracked,
        inventoryQty,
        inventoryPolicy,
        taxable,
        requiresShipping,
        weightGrams,
        barcode,
      }));
    } catch (error) {
      errors.push(`catalog row ${i + 2}: ${(error as Error).message}`);
    }
  }

  for (const product of productsByHandle.values()) {
    const signature = product.variants[0]?.options.map((o) => o.name).join("\u0000") ?? "";
    if (product.variants.some((variant) => variant.options.map((o) => o.name).join("\u0000") !== signature)) {
      errors.push(`product ${product.handle}: inconsistent variant option names`);
    }
  }

  const customerLines: string[] = [];
  const orderLines: string[] = [];
  const historyHash = createHash("sha256");
  let parsedRefunds = 0;
  let parsedOrdersTotalMinor = 0n;
  let parsedRefundedTotalMinor = 0n;

  const rawNdjsonLines = dataset.canonicalNdjson ? dataset.canonicalNdjson.trim().split("\n") : [];
  for (let i = 0; i < rawNdjsonLines.length; i++) {
    const line = rawNdjsonLines[i]!;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      errors.push(`ndjson line ${i + 1}: invalid JSON (${(error as Error).message})`);
      continue;
    }

    if (parsed.contract_version !== "archway.migration.v1") {
      errors.push(`ndjson line ${i + 1}: unexpected contract_version ${String(parsed.contract_version)}`);
      continue;
    }

    if (parsed.entity_type === "customer") {
      const externalId = String(parsed.external_id ?? "");
      const email = String(parsed.email ?? "");
      const firstName = String(parsed.first_name ?? "");
      const lastName = String(parsed.last_name ?? "");
      const acceptsMarketing = Boolean(parsed.accepts_email_marketing);
      const totalSpentMinor = Number(parsed.total_spent_minor ?? 0);
      if (!externalId || !email.includes("@") || !Number.isSafeInteger(totalSpentMinor)) {
        errors.push(`ndjson line ${i + 1}: invalid customer record ${externalId}`);
        continue;
      }
      customerLines.push(line);
      historyHash.update(customerHistoryDigestLine(email, firstName, lastName, acceptsMarketing));
    } else if (parsed.entity_type === "order") {
      const externalId = String(parsed.external_id ?? "");
      const orderCurrency = String(parsed.currency ?? "").toUpperCase();
      const subtotal = Number(parsed.subtotal_minor ?? 0);
      const tax = Number(parsed.tax_minor ?? 0);
      const shipping = Number(parsed.shipping_minor ?? 0);
      const discount = Number(parsed.discount_minor ?? 0);
      const total = Number(parsed.total_minor ?? 0);
      if (!externalId || !/^[A-Z]{3}$/.test(orderCurrency) || !Number.isSafeInteger(total) || subtotal - discount + shipping + tax !== total) {
        errors.push(`ndjson line ${i + 1}: order ${externalId} fails minor-unit reconciliation`);
        continue;
      }
      const parsedOrder = canonicalOrderDigestFromNdjson(parsed);
      if (parsedOrder.error) {
        errors.push(`ndjson line ${i + 1}: ${parsedOrder.error}`);
        continue;
      }
      if (parsedOrder.refundedSum > total) {
        errors.push(`ndjson line ${i + 1}: refunded total exceeds order total on ${externalId}`);
        continue;
      }
      parsedRefunds += parsedOrder.refundCount;
      parsedRefundedTotalMinor += BigInt(parsedOrder.refundedSum);
      orderLines.push(line);
      parsedOrdersTotalMinor += BigInt(total);
      historyHash.update(orderHistoryDigestLine(parsedOrder.digestInput));
    } else {
      errors.push(`ndjson line ${i + 1}: unknown entity_type ${String(parsed.entity_type)}`);
    }
  }

  const supportedFields: string[] = [];
  const conditionalFields: FieldCompatibilityEntry[] = [];
  const unsupportedFields: FieldCompatibilityEntry[] = [];

  for (const spec of FIELD_COMPATIBILITY_SPECS) {
    let affectedRows = 0;
    if (spec.scope === "catalog_csv") {
      if (!headerSet.has(spec.field)) continue;
      affectedRows = csvFieldHits.get(spec.field) ?? 0;
    } else if (spec.status === "supported") {
      affectedRows = spec.scope === "customers" ? customerLines.length : orderLines.length;
    } else {
      affectedRows = dataset.sourceFieldHits[spec.field] ?? 0;
    }

    if (spec.status === "supported") {
      supportedFields.push(spec.field);
    } else if (spec.status === "conditional") {
      conditionalFields.push({ ...spec, affectedRows });
    } else {
      unsupportedFields.push({ ...spec, affectedRows });
    }
  }

  // Flag any unexpected CSV columns not in our registry as unsupported rather than dropping them silently.
  const knownFields = new Set(FIELD_COMPATIBILITY_SPECS.map((spec) => spec.field));
  for (const header of headers) {
    if (!knownFields.has(header)) {
      unsupportedFields.push({
        field: header,
        scope: "catalog_csv",
        status: "unsupported",
        affectedRows: csvFieldHits.get(header) ?? 0,
        action: "Unmapped custom CSV column; map to a product metafield or drop explicitly",
      });
    }
  }

  return {
    products: [...productsByHandle.values()],
    collections: [...seenCollections],
    customerLines,
    orderLines,
    parsedProducts: productsByHandle.size,
    parsedSkus,
    parsedCollections: seenCollections.size,
    parsedCustomers: customerLines.length,
    parsedOrders: orderLines.length,
    parsedRefunds,
    parsedInventoryUnits,
    parsedCatalogValueMinor: String(parsedCatalogValueMinor),
    parsedOrdersTotalMinor: String(parsedOrdersTotalMinor),
    parsedRefundedTotalMinor: String(parsedRefundedTotalMinor),
    parsedCatalogChecksum: catalogHash.digest("hex"),
    parsedHistoryChecksum: historyHash.digest("hex"),
    errors,
    compatibility: {
      totalFieldsInspected: supportedFields.length + conditionalFields.length + unsupportedFields.length,
      supportedFieldCount: supportedFields.length,
      conditionalFieldCount: conditionalFields.length,
      unsupportedFieldCount: unsupportedFields.length,
      supportedFields,
      conditionalFields,
      unsupportedFields,
    },
  };
}

function chunkProductsBySkuBudget(products: readonly BenchProduct[], skuBudget: number): BenchProduct[][] {
  const batches: BenchProduct[][] = [];
  let current: BenchProduct[] = [];
  let currentSkus = 0;

  for (const product of products) {
    const count = product.variants.length;
    if (current.length > 0 && currentSkus + count > skuBudget) {
      batches.push(current);
      current = [];
      currentSkus = 0;
    }
    current.push(product);
    currentSkus += count;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function chunkItems<T>(items: readonly T[], maxPerBatch: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += maxPerBatch) {
    batches.push(items.slice(i, i + maxPerBatch));
  }
  return batches;
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  let hasError = false;
  let firstError: unknown;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!hasError) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  }));
  if (hasError) throw firstError;
  return results;
}

type ImportExecutionResult = {
  importedProducts: number;
  importedSkus: number;
  importedCollections: number;
  importedCustomers: number;
  importedOrders: number;
  importedInventoryUnits: number;
  importedCatalogChecksum: string;
  importedHistoryChecksum: string;
  batchLatenciesMs: number[];
  errorCount: number;
};

async function startDryRunLoopbackServer(orgId: string, token: string): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const base = `/admin/v1/orgs/${encodeURIComponent(orgId)}`;
  const catalogHash = createHash("sha256");
  const historyHash = createHash("sha256");
  const collections = new Set<string>();
  let importedProducts = 0;
  let importedSkus = 0;
  let importedInventoryUnits = 0;
  let importedCustomers = 0;
  let importedOrders = 0;

  const server: Server = createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const rawUrl = req.url ?? "/";
      const pathname = rawUrl.split("?")[0] ?? "/";

      if (req.method === "POST" && pathname === `${base}/import/dry-run-catalog`) {
        const body = JSON.parse(await text(req)) as { products?: BenchProduct[] };
        if (!Array.isArray(body.products)) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "Expected products array" }));
          return;
        }
        let batchSkus = 0;
        for (const product of body.products) {
          importedProducts++;
          if (product.collection) collections.add(product.collection);
          for (const variant of product.variants) {
            importedSkus++;
            batchSkus++;
            importedInventoryUnits += variant.inventoryQty;
            catalogHash.update(catalogDigestLine({
              handle: product.handle,
              title: product.title,
              descriptionHtml: product.descriptionHtml,
              vendor: product.vendor,
              productType: product.productType,
              tags: product.tags,
              collection: product.collection,
              taxCode: product.taxCode,
              seoTitle: product.seoTitle,
              seoDescription: product.seoDescription,
              material: product.material,
              sku: variant.sku,
              options: variant.options,
              priceMinor: variant.priceMinor,
              compareAtMinor: variant.compareAtMinor,
              inventoryTracked: variant.inventoryTracked,
              inventoryQty: variant.inventoryQty,
              inventoryPolicy: variant.inventoryPolicy,
              taxable: variant.taxable,
              requiresShipping: variant.requiresShipping,
              weightGrams: variant.weightGrams,
              barcode: variant.barcode,
            }));
          }
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          dryRun: true,
          acceptedProducts: body.products.length,
          acceptedSkus: batchSkus,
          rejected: 0,
        }));
        return;
      }

      if (req.method === "POST" && pathname === `${base}/import/canonical-ndjson`) {
        const raw = await text(req);
        const lines = raw.trim() ? raw.trim().split("\n") : [];
        let accepted = 0;
        let rejected = 0;
        const errors: { line: number; message: string }[] = [];
        for (let i = 0; i < lines.length; i++) {
          const parsed = JSON.parse(lines[i]!) as Record<string, unknown>;
          if (parsed.contract_version !== "archway.migration.v1") {
            rejected++;
            errors.push({ line: i + 1, message: "Unsupported contract_version" });
            continue;
          }
          if (parsed.entity_type === "customer") {
            importedCustomers++;
            accepted++;
            historyHash.update(
              customerHistoryDigestLine(
                String(parsed.email ?? ""),
                String(parsed.first_name ?? ""),
                String(parsed.last_name ?? ""),
                Boolean(parsed.accepts_email_marketing),
              ),
            );
          } else if (parsed.entity_type === "order") {
            const parsedOrder = canonicalOrderDigestFromNdjson(parsed);
            if (parsedOrder.error) {
              rejected++;
              errors.push({ line: i + 1, message: parsedOrder.error });
              continue;
            }
            importedOrders++;
            accepted++;
            historyHash.update(orderHistoryDigestLine(parsedOrder.digestInput));
          } else {
            rejected++;
            errors.push({ line: i + 1, message: `Unknown entity_type ${String(parsed.entity_type)}` });
          }
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          dryRun: true,
          accepted,
          created: accepted,
          updated: 0,
          unchanged: 0,
          skippedStale: 0,
          skippedDeleted: 0,
          rejected,
          errors,
        }));
        return;
      }

      if (req.method === "GET" && pathname === `${base}/import/dry-run-summary`) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          importedProducts,
          importedSkus,
          importedCollections: collections.size,
          importedInventoryUnits,
          importedCustomers,
          importedOrders,
          importedCatalogChecksum: catalogHash.digest("hex"),
          importedHistoryChecksum: historyHash.digest("hex"),
        }));
        return;
      }

      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: `Not found: ${pathname}` }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: (error as Error).message }));
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind loopback dry-run server");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function runDryRunImport(
  options: ResolvedBenchmarkOptions,
  audit: ParsedAudit,
): Promise<ImportExecutionResult> {
  const token = "dry-run-loopback-token";
  const server = await startDryRunLoopbackServer(options.orgId, token);
  const base = `${server.url}/admin/v1/orgs/${encodeURIComponent(options.orgId)}`;
  const batchLatenciesMs: number[] = [];

  try {
    const productBatches = chunkProductsBySkuBudget(audit.products, options.batchSize);
    for (const batch of productBatches) {
      const started = performance.now();
      const response = await fetch(`${base}/import/dry-run-catalog`, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ products: batch }),
      });
      if (!response.ok) {
        throw new Error(`Dry-run catalog batch failed with HTTP ${response.status}`);
      }
      const summary = (await response.json()) as { acceptedSkus: number; rejected: number };
      const expectedSkus = batch.reduce((sum, p) => sum + p.variants.length, 0);
      if (summary.rejected !== 0 || summary.acceptedSkus !== expectedSkus) {
        throw new Error(`Dry-run catalog batch mismatch: accepted=${summary.acceptedSkus}, expected=${expectedSkus}, rejected=${summary.rejected}`);
      }
      batchLatenciesMs.push(performance.now() - started);
    }

    const ndjsonBatches = [
      ...chunkItems(audit.customerLines, options.batchSize),
      ...chunkItems(audit.orderLines, options.batchSize),
    ];
    for (const batch of ndjsonBatches) {
      const started = performance.now();
      const response = await fetch(`${base}/import/canonical-ndjson?defaultCurrency=${encodeURIComponent(options.currency)}&dryRun=1`, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/x-ndjson",
        },
        body: `${batch.join("\n")}\n`,
      });
      if (!response.ok) {
        throw new Error(`Dry-run canonical NDJSON batch failed with HTTP ${response.status}`);
      }
      const summary = (await response.json()) as { accepted: number; rejected: number };
      if (summary.rejected !== 0 || summary.accepted !== batch.length) {
        throw new Error(`Dry-run NDJSON batch mismatch: accepted=${summary.accepted}, expected=${batch.length}, rejected=${summary.rejected}`);
      }
      batchLatenciesMs.push(performance.now() - started);
    }

    const summaryRes = await fetch(`${base}/import/dry-run-summary`, {
      method: "GET",
      redirect: "error",
      headers: { authorization: `Bearer ${token}` },
    });
    if (!summaryRes.ok) {
      throw new Error(`Dry-run summary request failed with HTTP ${summaryRes.status}`);
    }
    const totals = (await summaryRes.json()) as {
      importedProducts: number;
      importedSkus: number;
      importedCollections: number;
      importedInventoryUnits: number;
      importedCustomers: number;
      importedOrders: number;
      importedCatalogChecksum: string;
      importedHistoryChecksum: string;
    };

    return {
      ...totals,
      batchLatenciesMs,
      errorCount: 0,
    };
  } finally {
    await server.close();
  }
}

type SavedAdminLocation = {
  id: string;
  active?: boolean;
  isDefault?: boolean;
};

type SavedAdminProduct = {
  id: string;
  version: number;
  handle: string;
  title: string;
  descriptionHtml?: string | null;
  vendor?: string | null;
  productType?: string | null;
  tags?: string[];
  status?: string;
  taxCode?: string | null;
  seo?: { title?: string | null; description?: string | null } | null;
  variants: {
    id: string;
    sku: string | null;
    options?: { name: string; value: string }[];
    priceMinor: number;
    compareAtMinor?: number | null;
    barcode?: string | null;
    taxable: boolean;
    requiresShipping?: boolean;
    weightGrams?: number | null;
    inventoryPolicy?: string;
    inventoryTracked?: boolean;
    onHand?: number | null;
    onHandAtDefault?: number | null;
  }[];
  metafields?: { namespace: string; key: string; type: string; value: string }[];
};

type SavedAdminCollection = {
  id: string;
  handle: string;
  title: string;
  version: number;
  productsCount?: number;
  products?: { id: string; handle: string }[];
};

type SavedAdminCustomer = {
  id?: string;
  redacted?: boolean;
  email?: string;
  firstName?: string | null;
  lastName?: string | null;
  acceptsMarketing?: boolean;
};

type SavedAdminOrderLine = {
  id: string;
  sku: string | null;
  quantity: number;
  unitPriceMinor: string;
  discountMinor: string;
};

type SavedAdminRefundLineItem = {
  lineItemId: string;
  quantity: number;
  subtotalMinor: string;
  taxMinor: string;
  restockType: string;
};

type SavedAdminRefund = {
  id: string;
  amountMinor: string;
  refundLineItems?: SavedAdminRefundLineItem[];
};

type SavedAdminOrderDetail = {
  order: {
    id: string;
    currency: string;
    totals: {
      subtotalMinor: string;
      discountMinor: string;
      shippingMinor: string;
      taxMinor: string;
      totalMinor: string;
      refundedMinor: string;
    };
  } | null;
  lines?: SavedAdminOrderLine[];
  refunds?: SavedAdminRefund[];
  customer?: {
    id: string;
    email: string | null;
  } | null;
};

async function runLiveImport(
  options: ResolvedBenchmarkOptions,
  audit: ParsedAudit,
): Promise<ImportExecutionResult> {
  const token = options.ownerKey;
  if (!token) {
    throw new Error("Live mode requires ARCHWAY_OWNER_KEY (or ARCHWAY_ADMIN_KEY) in the environment.");
  }

  const readyRes = await fetch(`${options.apiUrl}/ready`, { method: "GET", redirect: "error" });
  if (!readyRes.ok) {
    const excerpt = (await readyRes.text()).slice(0, 200).trim();
    throw new Error(`Live preflight GET ${options.apiUrl}/ready failed with HTTP ${readyRes.status}${excerpt ? `: ${excerpt}` : ""}`);
  }

  const base = `${options.apiUrl}/admin/v1/orgs/${encodeURIComponent(options.orgId)}`;

  async function adminJson<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: object,
    idempotencyKey?: string,
  ): Promise<T> {
    const response = await fetch(`${base}${path}`, {
      method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 202) {
      throw new Error(`${method} ${path} returned HTTP 202 (awaiting merchant approval); use an owner key or approve policy.`);
    }
    if (!response.ok) {
      const excerpt = (await response.text()).slice(0, 200).trim();
      throw new Error(`${method} ${path} failed with HTTP ${response.status}${excerpt ? `: ${excerpt}` : ""}`);
    }
    return (await response.json()) as T;
  }

  // Verify destination shop currency before any writes (new variants inherit shop currency).
  const shop = await adminJson<{ currencyCode?: string }>("GET", "/shop");
  const shopCurrency = shop.currencyCode?.trim().toUpperCase();
  if (!shopCurrency) {
    throw new Error("Live preflight GET /shop did not return a valid currencyCode.");
  }
  if (shopCurrency !== options.currency) {
    throw new Error(
      `Destination shop currency is ${shopCurrency}, which does not match --currency ${options.currency}. Pass --currency ${shopCurrency} or target a ${options.currency} shop.`,
    );
  }

  // Resolve active destination location so POST /products writes real inventoryQuantities atomically.
  const locationRes = await adminJson<{ locations?: SavedAdminLocation[] }>("GET", "/locations");
  const locations = locationRes.locations ?? [];
  const defaultLocation = locations.find((loc) => loc.isDefault && loc.active !== false) ??
    locations.find((loc) => loc.active !== false);
  if (!defaultLocation?.id) {
    throw new Error("Live import requires at least one active location from GET /locations to persist inventory quantities.");
  }

  // Fail closed before any writes when a collection exceeds GET /collections/:id's 500-product readback cap.
  const expectedCountsByCollection = new Map<string, number>();
  for (const product of audit.products) {
    if (!product.collection) continue;
    expectedCountsByCollection.set(product.collection, (expectedCountsByCollection.get(product.collection) ?? 0) + 1);
  }
  for (const [title, count] of expectedCountsByCollection) {
    if (count > MAX_VERIFIABLE_COLLECTION_PRODUCTS) {
      throw new Error(
        `Collection ${JSON.stringify(title)} has ${count} products, exceeding GET /collections/:id's ${MAX_VERIFIABLE_COLLECTION_PRODUCTS}-product readback cap. Raise --collections so each collection has at most ${MAX_VERIFIABLE_COLLECTION_PRODUCTS} products in live mode.`,
      );
    }
  }

  const batchLatenciesMs: number[] = [];

  // 1. Resolve or create all destination collections up front.
  const collectionsByTitle = new Map<string, { id: string; version: number; handle: string; title: string; productIds: string[]; expectedHandles: Set<string> }>();
  for (const title of audit.collections) {
    const handle = collectionHandleOf(title);
    const existing = await adminJson<{ collection: { id: string; version: number; handle: string; title: string } | null }>(
      "GET",
      `/collections?handle=${encodeURIComponent(handle)}`,
    );
    if (existing.collection?.id) {
      collectionsByTitle.set(title, {
        id: existing.collection.id,
        version: existing.collection.version,
        handle,
        title,
        productIds: [],
        expectedHandles: new Set(),
      });
    } else {
      const created = await adminJson<{ id: string; version: number }>(
        "POST",
        "/collections",
        { title, handle, descriptionHtml: "", sortOrder: "manual" },
        `bench-${options.seed}-collection-${handle}`,
      );
      if (!created.id || typeof created.version !== "number") {
        throw new Error(`POST /collections for ${handle} returned an invalid collection summary`);
      }
      collectionsByTitle.set(title, {
        id: created.id,
        version: created.version,
        handle,
        title,
        productIds: [],
        expectedHandles: new Set(),
      });
    }
  }

  // 2. Create products with taxCode, seo, and per-location inventoryQuantities, then persist custom.material metafields.
  const productBatches = chunkProductsBySkuBudget(audit.products, options.batchSize);
  for (const batch of productBatches) {
    const batchStart = performance.now();
    const createdBatch = await runWithConcurrency(batch, options.concurrency, async (product) => {
      const created = await adminJson<{ id?: string; variants?: unknown[] }>(
        "POST",
        "/products",
        {
          handle: product.handle,
          title: product.title,
          descriptionHtml: product.descriptionHtml,
          vendor: product.vendor,
          productType: product.productType,
          tags: product.tags,
          status: "draft",
          taxCode: product.taxCode || null,
          seo: { title: product.seoTitle || null, description: product.seoDescription || null },
          variants: product.variants.map((variant) => ({
            sku: variant.sku,
            priceMinor: variant.priceMinor,
            compareAtMinor: variant.compareAtMinor,
            taxable: variant.taxable,
            requiresShipping: variant.requiresShipping,
            weightGrams: variant.weightGrams,
            barcode: variant.barcode,
            inventoryPolicy: variant.inventoryPolicy,
            inventoryTracked: variant.inventoryTracked,
            options: variant.options,
            inventoryQuantities: [
              { locationId: defaultLocation.id, availableQuantity: variant.inventoryQty },
            ],
          })),
        },
        `bench-${options.seed}-product-${product.handle}`,
      );
      if (!created.id || !Array.isArray(created.variants) || created.variants.length !== product.variants.length) {
        throw new Error(
          `POST /products for ${product.handle} returned invalid id or variant ID count (${created.variants?.length ?? 0} vs expected ${product.variants.length})`,
        );
      }
      return { product, productId: created.id };
    });

    const metafieldEntries = createdBatch
      .filter(({ product }) => product.material !== "")
      .map(({ product, productId }) => ({
        ownerType: "PRODUCT",
        ownerId: productId,
        namespace: "custom",
        key: "material",
        type: "single_line_text_field",
        value: product.material,
      }));
    for (const chunk of chunkItems(metafieldEntries, MAX_METAFIELDS_PER_BATCH)) {
      await adminJson("PUT", "/metafields", { metafields: chunk });
    }

    for (const { product, productId } of createdBatch) {
      if (product.collection) {
        const col = collectionsByTitle.get(product.collection);
        if (col) {
          col.productIds.push(productId);
          col.expectedHandles.add(product.handle);
        }
      }
    }
    batchLatenciesMs.push(performance.now() - batchStart);
  }

  // 3. Persist collection memberships (sequential per collection to honor optimistic expectedVersion locking).
  await runWithConcurrency([...collectionsByTitle.values()], options.concurrency, async (collection) => {
    for (const productId of collection.productIds) {
      const updated = await adminJson<{ id: string; version: number }>(
        "PUT",
        `/collections/${encodeURIComponent(collection.id)}/products/${encodeURIComponent(productId)}`,
        { expectedVersion: collection.version },
        `bench-${options.seed}-col-member-${collection.handle}-${productId}-v${collection.version}`,
      );
      if (typeof updated.version === "number") {
        collection.version = updated.version;
      }
    }
  });

  // 4. Verify collections via GET /collections/:id and map persisted memberships back to products.
  const persistedCollectionByProductHandle = new Map<string, string>();
  let verifiedCollections = 0;
  const collectionDetails = await runWithConcurrency([...collectionsByTitle.values()], options.concurrency, async (collection) => {
    const detail = await adminJson<SavedAdminCollection>("GET", `/collections/${encodeURIComponent(collection.id)}`);
    return { expected: collection, detail };
  });
  for (const { expected, detail } of collectionDetails) {
    const savedMembers = detail.products ?? [];
    const savedHandles = new Set(savedMembers.map((member) => member.handle));
    const countMatches = detail.productsCount === expected.expectedHandles.size;
    const allListedExpected = savedMembers.every((member) => expected.expectedHandles.has(member.handle));
    const fullSetVerified = countMatches &&
      savedMembers.length === expected.expectedHandles.size &&
      savedHandles.size === expected.expectedHandles.size &&
      allListedExpected;
    if (fullSetVerified) {
      verifiedCollections++;
      for (const handle of savedHandles) {
        persistedCollectionByProductHandle.set(handle, detail.title);
      }
    }
  }

  // 5. Read back every created product from GET /products?handle=... and hash persisted values with zero source fallbacks.
  const persistedProducts = await runWithConcurrency(audit.products, options.concurrency, async (product) => {
    const lookup = await adminJson<{ product: SavedAdminProduct | null }>(
      "GET",
      `/products?handle=${encodeURIComponent(product.handle)}`,
    );
    if (!lookup.product) {
      throw new Error(`Persisted readback GET /products?handle=${product.handle} returned null`);
    }
    return { expected: product, saved: lookup.product };
  });

  const catalogHash = createHash("sha256");
  let importedProducts = 0;
  let importedSkus = 0;
  let importedInventoryUnits = 0;

  for (const { expected, saved } of persistedProducts) {
    if (saved.status !== "draft") {
      throw new Error(`Persisted product ${expected.handle} has status ${JSON.stringify(saved.status)}, expected "draft"`);
    }
    if (saved.variants.length !== expected.variants.length) {
      throw new Error(
        `Persisted product ${expected.handle} has ${saved.variants.length} variants, expected ${expected.variants.length}`,
      );
    }
    if (!Array.isArray(saved.tags)) {
      throw new Error(`Persisted product ${expected.handle} returned no tags array`);
    }
    importedProducts++;
    const savedBySku = new Map(saved.variants.map((variant) => [variant.sku ?? "", variant]));
    const savedDescriptionHtml = saved.descriptionHtml ?? "";
    const savedVendor = saved.vendor ?? "";
    const savedProductType = saved.productType ?? "";
    const savedTaxCode = saved.taxCode ?? "";
    const savedSeoTitle = saved.seo?.title ?? "";
    const savedSeoDescription = saved.seo?.description ?? "";
    const savedMaterial = saved.metafields?.find(
      (mf) => mf.namespace === "custom" && mf.key === "material",
    )?.value ?? "";
    const savedCollection = persistedCollectionByProductHandle.get(expected.handle) ?? "";

    for (const expectedVariant of expected.variants) {
      const savedVariant = savedBySku.get(expectedVariant.sku);
      if (!savedVariant) {
        throw new Error(`Persisted product ${expected.handle} is missing variant SKU ${expectedVariant.sku}`);
      }
      const savedQty = savedVariant.onHandAtDefault ?? savedVariant.onHand;
      if (typeof savedQty !== "number") {
        throw new Error(`Persisted variant ${expectedVariant.sku} has no numeric on-hand inventory level`);
      }
      if (!Array.isArray(savedVariant.options)) {
        throw new Error(`Persisted variant ${expectedVariant.sku} returned no options array`);
      }
      if (savedVariant.inventoryPolicy !== "deny" && savedVariant.inventoryPolicy !== "continue") {
        throw new Error(`Persisted variant ${expectedVariant.sku} returned invalid inventoryPolicy ${JSON.stringify(savedVariant.inventoryPolicy)}`);
      }
      if (typeof savedVariant.inventoryTracked !== "boolean") {
        throw new Error(`Persisted variant ${expectedVariant.sku} returned no boolean inventoryTracked`);
      }
      if (typeof savedVariant.requiresShipping !== "boolean") {
        throw new Error(`Persisted variant ${expectedVariant.sku} returned no boolean requiresShipping`);
      }
      if (typeof savedVariant.weightGrams !== "number") {
        throw new Error(`Persisted variant ${expectedVariant.sku} returned no numeric weightGrams`);
      }
      const savedCompareAt = savedVariant.compareAtMinor ?? null;
      importedSkus++;
      importedInventoryUnits += savedQty;
      catalogHash.update(catalogDigestLine({
        handle: saved.handle,
        title: saved.title,
        descriptionHtml: savedDescriptionHtml,
        vendor: savedVendor,
        productType: savedProductType,
        tags: saved.tags,
        collection: savedCollection,
        taxCode: savedTaxCode,
        seoTitle: savedSeoTitle,
        seoDescription: savedSeoDescription,
        material: savedMaterial,
        sku: savedVariant.sku ?? "",
        options: savedVariant.options,
        priceMinor: savedVariant.priceMinor,
        compareAtMinor: savedCompareAt,
        inventoryTracked: savedVariant.inventoryTracked,
        inventoryQty: savedQty,
        inventoryPolicy: savedVariant.inventoryPolicy,
        taxable: savedVariant.taxable,
        requiresShipping: savedVariant.requiresShipping,
        weightGrams: savedVariant.weightGrams,
        barcode: savedVariant.barcode ?? "",
      }));
    }
  }

  // 6. Send canonical NDJSON batches, failing closed on any rejected or skipped records.
  const sendNdjsonBatches = async (lines: readonly string[]) => {
    const batches = chunkItems(lines, options.batchSize);
    for (const batch of batches) {
      const started = performance.now();
      const response = await fetch(`${base}/import/canonical-ndjson?defaultCurrency=${encodeURIComponent(options.currency)}`, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/x-ndjson",
        },
        body: `${batch.join("\n")}\n`,
      });
      if (response.status === 202) {
        throw new Error("POST /import/canonical-ndjson returned HTTP 202 (awaiting merchant approval); use an owner key.");
      }
      if (!response.ok) {
        const excerpt = (await response.text()).slice(0, 200).trim();
        throw new Error(`POST /import/canonical-ndjson failed with HTTP ${response.status}${excerpt ? `: ${excerpt}` : ""}`);
      }
      const summary = (await response.json()) as {
        accepted: number;
        created?: number;
        updated?: number;
        unchanged?: number;
        skippedStale?: number;
        skippedDeleted?: number;
        rejected: number;
        errors?: { line?: number; message?: string }[];
      };
      const created = summary.created ?? 0;
      const updated = summary.updated ?? 0;
      const unchanged = summary.unchanged ?? 0;
      const skippedStale = summary.skippedStale ?? 0;
      const skippedDeleted = summary.skippedDeleted ?? 0;
      const accounted = created + updated + unchanged + skippedStale + skippedDeleted;
      // Reject rejected, deleted/redacted, or unaccounted records immediately.
      // skippedStale occurs on identical live reruns and must pass Step 7 persisted readback.
      if (summary.rejected !== 0 || summary.accepted !== batch.length || skippedDeleted !== 0 || accounted !== batch.length) {
        const detail = summary.errors?.[0]?.message ? ` (${summary.errors[0].message})` : "";
        throw new Error(
          `Canonical NDJSON batch rejected, skipped, or incomplete: accepted=${summary.accepted}, expected=${batch.length}, rejected=${summary.rejected}, skippedStale=${skippedStale}, skippedDeleted=${skippedDeleted}${detail}`,
        );
      }
      batchLatenciesMs.push(performance.now() - started);
    }
  };

  await sendNdjsonBatches(audit.customerLines);
  await sendNdjsonBatches(audit.orderLines);

  // 7. Read back persisted customers and orders from the engine and compute historyChecksum from saved records.
  const expectedCustomers = audit.customerLines.map((line) => JSON.parse(line) as { email: string });
  const expectedOrders = audit.orderLines.map((line) => JSON.parse(line) as { external_id: string; email: string });

  const persistedCustomers = await runWithConcurrency(expectedCustomers, options.concurrency, async (customer) => {
    const lookup = await adminJson<{ customer: SavedAdminCustomer | null }>(
      "GET",
      `/customers?email=${encodeURIComponent(customer.email)}`,
    );
    if (!lookup.customer?.id || lookup.customer.redacted || !lookup.customer.email) {
      throw new Error(`Persisted readback GET /customers?email=${customer.email} returned missing or redacted customer`);
    }
    if (typeof lookup.customer.acceptsMarketing !== "boolean") {
      throw new Error(`Persisted readback GET /customers?email=${customer.email} returned no boolean acceptsMarketing`);
    }
    return lookup.customer;
  });

  const persistedCustomerIdByEmail = new Map<string, string>(
    persistedCustomers.map((customer) => [(customer.email ?? "").toLowerCase(), customer.id!]),
  );

  const persistedOrders = await runWithConcurrency(expectedOrders, options.concurrency, async (order) => {
    const refLookup = await adminJson<{ order: { id: string } | null }>(
      "GET",
      `/orders-by-source/${encodeURIComponent(order.external_id)}`,
    );
    if (!refLookup.order?.id) {
      throw new Error(`Persisted readback GET /orders-by-source/${order.external_id} returned null`);
    }
    const detail = await adminJson<SavedAdminOrderDetail>(
      "GET",
      `/orders/${encodeURIComponent(refLookup.order.id)}`,
    );
    if (!detail.order?.totals || !Array.isArray(detail.lines) || !Array.isArray(detail.refunds)) {
      throw new Error(`Persisted readback GET /orders/${refLookup.order.id} returned incomplete order detail`);
    }
    if (!detail.customer?.id || !detail.customer.email) {
      throw new Error(`Persisted readback GET /orders/${refLookup.order.id} returned no customer association`);
    }
    return { externalId: order.external_id, expectedEmail: order.email.toLowerCase(), detail };
  });

  const historyHash = createHash("sha256");
  for (const savedCustomer of persistedCustomers) {
    historyHash.update(
      customerHistoryDigestLine(
        savedCustomer.email ?? "",
        savedCustomer.firstName ?? "",
        savedCustomer.lastName ?? "",
        Boolean(savedCustomer.acceptsMarketing),
      ),
    );
  }
  for (const { externalId, expectedEmail, detail } of persistedOrders) {
    const savedOrder = detail.order!;
    const savedLines = detail.lines!;
    const savedRefunds = detail.refunds!;
    const savedCustomer = detail.customer!;
    const savedCustomerEmail = (savedCustomer.email ?? "").toLowerCase();
    const expectedCustomerId = persistedCustomerIdByEmail.get(expectedEmail);
    if (!expectedCustomerId || savedCustomer.id !== expectedCustomerId || savedCustomerEmail !== expectedEmail) {
      throw new Error(
        `Persisted order ${externalId} customer mismatch: got ${savedCustomer.id} (${savedCustomerEmail}), expected ${expectedCustomerId ?? "unknown"} (${expectedEmail})`,
      );
    }
    const lineById = new Map(savedLines.map((line) => [line.id, line]));
    const refundDigests: OrderRefundDigest[] = savedRefunds.map((refund) => {
      const items = refund.refundLineItems ?? [];
      return {
        amountMinor: String(refund.amountMinor),
        lineItems: items.map((rl) => {
          const line = lineById.get(rl.lineItemId);
          if (!line) {
            throw new Error(`Persisted refund ${refund.id} on order ${externalId} references unknown lineItemId ${rl.lineItemId}`);
          }
          return {
            sku: line.sku ?? "",
            quantity: rl.quantity,
            subtotalMinor: String(rl.subtotalMinor),
            taxMinor: String(rl.taxMinor),
            restockType: String(rl.restockType).toUpperCase(),
          };
        }),
      };
    });
    historyHash.update(
      orderHistoryDigestLine({
        externalId,
        customerEmail: savedCustomerEmail,
        currency: savedOrder.currency,
        subtotalMinor: String(savedOrder.totals.subtotalMinor),
        discountMinor: String(savedOrder.totals.discountMinor),
        shippingMinor: String(savedOrder.totals.shippingMinor),
        taxMinor: String(savedOrder.totals.taxMinor),
        totalMinor: String(savedOrder.totals.totalMinor),
        refundedMinor: String(savedOrder.totals.refundedMinor),
        lines: savedLines.map((line) => ({
          sku: line.sku ?? "",
          quantity: line.quantity,
          unitPriceMinor: String(line.unitPriceMinor),
          discountMinor: String(line.discountMinor),
        })),
        refunds: refundDigests,
      }),
    );
  }

  return {
    importedProducts,
    importedSkus,
    importedCollections: verifiedCollections,
    importedCustomers: persistedCustomers.length,
    importedOrders: persistedOrders.length,
    importedInventoryUnits,
    importedCatalogChecksum: catalogHash.digest("hex"),
    importedHistoryChecksum: historyHash.digest("hex"),
    batchLatenciesMs,
    errorCount: 0,
  };
}

/** Run the complete synthetic Shopify export generation, parse/audit, import benchmark, and integrity check. */
export async function runMigrationBenchmark(rawOptions: Partial<BenchmarkOptions> = {}): Promise<BenchmarkReport> {
  const options = resolveOptions(rawOptions);

  const genStart = performance.now();
  const dataset = generateShopifyDataset(options);
  const generationMs = performance.now() - genStart;

  const parseStart = performance.now();
  const audit = parseAndAuditDataset(dataset);
  const parseValidationMs = performance.now() - parseStart;

  if (audit.errors.length > 0) {
    throw new Error(`Synthetic export failed local parse/validation (${audit.errors.length} error(s)): ${audit.errors[0]}`);
  }

  const importStart = performance.now();
  const imported = options.mode === "dry-run"
    ? await runDryRunImport(options, audit)
    : await runLiveImport(options, audit);
  const importMs = performance.now() - importStart;

  const totalMs = generationMs + parseValidationMs + importMs;
  const totalRecords = dataset.expectedSkus + dataset.expectedCustomers + dataset.expectedOrders;
  const importSec = Math.max(importMs / 1000, 0.0001);
  const totalSec = Math.max(totalMs / 1000, 0.0001);

  const skuDelta = dataset.expectedSkus - imported.importedSkus;
  const catalogChecksumMatch = dataset.catalogChecksum === audit.parsedCatalogChecksum &&
    dataset.catalogChecksum === imported.importedCatalogChecksum;
  const historyChecksumMatch = dataset.historyChecksum === audit.parsedHistoryChecksum &&
    dataset.historyChecksum === imported.importedHistoryChecksum;
  const silentDrops =
    Math.abs(dataset.expectedSkus - imported.importedSkus) +
    Math.abs(dataset.expectedProducts - imported.importedProducts) +
    Math.abs(dataset.expectedCollections - imported.importedCollections) +
    Math.abs(dataset.expectedCustomers - imported.importedCustomers) +
    Math.abs(dataset.expectedOrders - imported.importedOrders);
  const errorCount = audit.errors.length + imported.errorCount;
  const passed =
    errorCount === 0 &&
    silentDrops === 0 &&
    catalogChecksumMatch &&
    historyChecksumMatch &&
    dataset.expectedCollections === imported.importedCollections &&
    dataset.expectedInventoryUnits === imported.importedInventoryUnits;

  const report: BenchmarkReport = {
    schemaVersion: "archway.migration-benchmark.v1",
    mode: options.mode,
    modeDetail: options.mode === "dry-run"
      ? "in-process loopback HTTP mock and real RFC 4180 CSV parser, no PostgreSQL writes"
      : `live Archway Commerce engine at ${options.apiUrl}, org ${options.orgId}`,
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    seed: options.seed,
    currency: options.currency,
    batchSize: options.batchSize,
    concurrency: options.concurrency,
    dataset: {
      products: dataset.expectedProducts,
      skus: dataset.expectedSkus,
      collections: dataset.expectedCollections,
      customers: dataset.expectedCustomers,
      orders: dataset.expectedOrders,
      refunds: dataset.expectedRefunds,
      catalogCsvBytes: Buffer.byteLength(dataset.catalogCsv, "utf8"),
      canonicalNdjsonBytes: Buffer.byteLength(dataset.canonicalNdjson, "utf8"),
      edgeCases: dataset.edgeCases,
    },
    timing: {
      generationMs: roundMs(generationMs),
      parseValidationMs: roundMs(parseValidationMs),
      importMs: roundMs(importMs),
      totalMs: roundMs(totalMs),
      importSkusPerSec: Math.round(dataset.expectedSkus / importSec),
      endToEndSkusPerSec: Math.round(dataset.expectedSkus / totalSec),
      importRecordsPerSec: Math.round(totalRecords / importSec),
      underFiveMinutes: totalMs < FIVE_MINUTES_MS,
      batchLatencyMs: computeLatencySummary(imported.batchLatenciesMs),
    },
    integrity: {
      sourceSkus: dataset.expectedSkus,
      importedSkus: imported.importedSkus,
      skuDelta,
      sourceProducts: dataset.expectedProducts,
      importedProducts: imported.importedProducts,
      sourceCollections: dataset.expectedCollections,
      importedCollections: imported.importedCollections,
      sourceCustomers: dataset.expectedCustomers,
      importedCustomers: imported.importedCustomers,
      sourceOrders: dataset.expectedOrders,
      importedOrders: imported.importedOrders,
      sourceInventoryUnits: dataset.expectedInventoryUnits,
      importedInventoryUnits: imported.importedInventoryUnits,
      totalCatalogValueMinor: dataset.expectedCatalogValueMinor,
      totalOrdersMinor: dataset.expectedOrdersTotalMinor,
      totalRefundedMinor: dataset.expectedRefundedTotalMinor,
      catalogChecksum: dataset.catalogChecksum,
      importedCatalogChecksum: imported.importedCatalogChecksum,
      catalogChecksumMatch,
      historyChecksum: dataset.historyChecksum,
      importedHistoryChecksum: imported.importedHistoryChecksum,
      historyChecksumMatch,
      errorCount,
      silentDrops,
      passed,
    },
    compatibility: audit.compatibility,
  };

  if (!report.integrity.passed) {
    throw new Error(
      `Migration benchmark integrity check failed: silentDrops=${silentDrops}, catalogChecksumMatch=${catalogChecksumMatch}, historyChecksumMatch=${historyChecksumMatch}`,
    );
  }
  return report;
}

function formatInt(value: number): string {
  return value.toLocaleString("en-US");
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function formatMarkdownReport(report: BenchmarkReport): string {
  const { dataset, timing, integrity, compatibility } = report;
  const lines: string[] = [
    "# Shopify to Archway migration benchmark",
    "",
    `- Mode: \`${report.mode}\` (${report.modeDetail})`,
    `- Runtime: Node \`${report.nodeVersion}\` on \`${report.platform}\``,
    `- Seed: \`${report.seed}\`, currency: \`${report.currency}\`, batch size: \`${report.batchSize}\`, live concurrency: \`${report.concurrency}\``,
    `- Verdict: **${integrity.passed ? "PASS" : "FAIL"}** (${formatInt(dataset.skus)} SKUs + ${formatInt(dataset.customers)} customers + ${formatInt(dataset.orders)} orders in \`${timing.totalMs.toFixed(2)} ms\`, 5-minute budget: **${timing.underFiveMinutes ? "PASS" : "FAIL"}**)`,
    "",
    "## Performance",
    "",
    "| Metric | Measured value |",
    "| --- | --- |",
    `| Synthetic export generation | \`${timing.generationMs.toFixed(2)} ms\` |`,
    `| CSV and NDJSON parse and validation | \`${timing.parseValidationMs.toFixed(2)} ms\` |`,
    `| Batched HTTP import (${timing.batchLatencyMs.batchCount} batches) | \`${timing.importMs.toFixed(2)} ms\` |`,
    `| Total end-to-end runtime | \`${timing.totalMs.toFixed(2)} ms\` |`,
    `| Import throughput (SKUs/sec) | \`${formatInt(timing.importSkusPerSec)} SKUs/sec\` |`,
    `| End-to-end throughput (SKUs/sec) | \`${formatInt(timing.endToEndSkusPerSec)} SKUs/sec\` |`,
    `| Import throughput (all records/sec) | \`${formatInt(timing.importRecordsPerSec)} records/sec\` |`,
    `| Batch latency p50 / p95 / max | \`${timing.batchLatencyMs.p50Ms.toFixed(2)} ms\` / \`${timing.batchLatencyMs.p95Ms.toFixed(2)} ms\` / \`${timing.batchLatencyMs.maxMs.toFixed(2)} ms\` |`,
    "",
    "## Dataset and integrity verification",
    "",
    "| Check | Source | Imported | Status |",
    "| --- | --- | --- | --- |",
    `| Products | ${formatInt(integrity.sourceProducts)} | ${formatInt(integrity.importedProducts)} | ${integrity.sourceProducts === integrity.importedProducts ? "PASS" : "FAIL"} |`,
    `| SKUs (variants) | ${formatInt(integrity.sourceSkus)} | ${formatInt(integrity.importedSkus)} | ${integrity.skuDelta === 0 ? "PASS" : "FAIL"} |`,
    `| Collections | ${formatInt(integrity.sourceCollections)} | ${formatInt(integrity.importedCollections)} | ${integrity.sourceCollections === integrity.importedCollections ? "PASS" : "FAIL"} |`,
    `| Customers | ${formatInt(integrity.sourceCustomers)} | ${formatInt(integrity.importedCustomers)} | ${integrity.sourceCustomers === integrity.importedCustomers ? "PASS" : "FAIL"} |`,
    `| Historical orders (${formatInt(dataset.refunds)} refunds) | ${formatInt(integrity.sourceOrders)} | ${formatInt(integrity.importedOrders)} | ${integrity.sourceOrders === integrity.importedOrders ? "PASS" : "FAIL"} |`,
    `| Inventory units | ${formatInt(integrity.sourceInventoryUnits)} | ${formatInt(integrity.importedInventoryUnits)} | ${integrity.sourceInventoryUnits === integrity.importedInventoryUnits ? "PASS" : "FAIL"} |`,
    `| Catalog SHA-256 checksum | \`${integrity.catalogChecksum.slice(0, 16)}\` | \`${integrity.importedCatalogChecksum.slice(0, 16)}\` | ${integrity.catalogChecksumMatch ? "PASS" : "FAIL"} |`,
    `| History SHA-256 checksum | \`${integrity.historyChecksum.slice(0, 16)}\` | \`${integrity.importedHistoryChecksum.slice(0, 16)}\` | ${integrity.historyChecksumMatch ? "PASS" : "FAIL"} |`,
    `| Silent drops / errors | 0 / 0 | ${integrity.silentDrops} / ${integrity.errorCount} | ${integrity.silentDrops === 0 && integrity.errorCount === 0 ? "PASS" : "FAIL"} |`,
    "",
    `- Payload sizes: Products CSV \`${formatBytes(dataset.catalogCsvBytes)}\`, Canonical NDJSON \`${formatBytes(dataset.canonicalNdjsonBytes)}\`.`,
    `- Exact minor-unit totals (${report.currency}): catalog sum \`${integrity.totalCatalogValueMinor}\`, orders sum \`${integrity.totalOrdersMinor}\`, refunded sum \`${integrity.totalRefundedMinor}\`.`,
    `- Edge cases exercised: ${formatInt(dataset.edgeCases.utf8Products)} UTF-8 products, ${formatInt(dataset.edgeCases.multiOptionProducts)} multi-option products, ${formatInt(dataset.edgeCases.zeroInventorySkus)} zero-inventory SKUs, ${formatInt(dataset.edgeCases.nonTaxableSkus)} non-taxable SKUs, ${formatInt(dataset.edgeCases.partiallyRefundedOrders)} partially refunded orders, ${formatInt(dataset.edgeCases.fullyRefundedOrders)} fully refunded orders.`,
    "",
    "## Compatibility and unsupported-field diff",
    "",
    `Inspected **${compatibility.totalFieldsInspected}** Shopify export fields: **${compatibility.supportedFieldCount}** supported 1:1, **${compatibility.conditionalFieldCount}** conditional (manual follow-up), and **${compatibility.unsupportedFieldCount}** unsupported (flagged, zero silent drops).`,
    "",
    "| Status | Field | Scope | Affected rows | Migration action |",
    "| --- | --- | --- | --- | --- |",
  ];

  for (const item of [...compatibility.conditionalFields, ...compatibility.unsupportedFields]) {
    lines.push(
      `| \`${item.status}\` | \`${item.field}\` | \`${item.scope}\` | ${formatInt(item.affectedRows)} | ${item.action} |`,
    );
  }

  lines.push(
    "",
    `Supported 1:1 fields (${compatibility.supportedFieldCount}): ${compatibility.supportedFields.map((field) => `\`${field}\``).join(", ")}.`,
    "",
    "## Remaining manual cutover steps",
    "",
    "1. Invite imported customers for passwordless one-time-code sign-in via `POST /admin/v1/orgs/:orgId/customers/:customerId/send-invite` (passwords never transfer from Shopify).",
    "2. Arrange a separate PCI-compliant subscription payment-token transfer with your payment provider or keep active subscriptions on Shopify until they end.",
    "3. Copy product media to your verified media host (or allowlist origins in `ARCHWAY_MEDIA_ORIGINS`) and configure Stripe Tax, carrier rates, and webhooks.",
    "",
  );

  return lines.join("\n");
}

export function formatJsonReport(report: BenchmarkReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function usageText(): string {
  return [
    "Usage: node examples/shopify-import-rehearsal/benchmark.ts [options]",
    "",
    "Generate a deterministic Shopify catalog and order history export, benchmark",
    "import throughput and batch latency, verify SHA-256 integrity with zero silent",
    "drops, and emit a supported, conditional, and unsupported field diff report.",
    "",
    "Options:",
    `  --skus <N>           Number of variant SKUs to generate (default: ${DEFAULT_SKUS})`,
    `  --orders <M>         Number of historical orders to generate (default: ${DEFAULT_ORDERS})`,
    "  --customers <C>      Number of customers to generate (default: ceil(orders / 2))",
    "  --collections <K>    Number of collections to generate (default: 4..50 based on --skus)",
    `  --batch-size <B>     Target SKUs or NDJSON records per HTTP batch, 1..1000 (default: ${DEFAULT_BATCH_SIZE})`,
    `  --concurrency <W>    Concurrent product writes in live mode, 1..32 (default: ${DEFAULT_CONCURRENCY})`,
    `  --seed <S>           Deterministic PRNG seed (default: ${DEFAULT_SEED})`,
    `  --currency <ISO>     3-letter ISO currency code (default: ${DEFAULT_CURRENCY})`,
    "  --mode <mode>        dry-run (in-process loopback HTTP mock) or live (default: dry-run)",
    `  --api-url <url>      Target engine URL for --mode live (default: ${DEFAULT_API_URL})`,
    `  --org-id <uuid>      Target org UUID for --mode live (default: ${DEFAULT_ORG_ID})`,
    "  --format <fmt>       Report output format: markdown or json (default: markdown)",
    "  -h, --help           Show this help text and exit",
    "",
    "Environment (live mode):",
    "  ARCHWAY_OWNER_KEY    Demo owner key (cmk_...) required when --mode live is set",
  ].join("\n");
}

function parseIntArg(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`--${name} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) {
    throw new Error(`--${name} is out of safe integer range: ${raw}`);
  }
  return value;
}

export function parseCliArgs(argv: readonly string[]): { help: true } | { help: false; options: ResolvedBenchmarkOptions } {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      skus: { type: "string" },
      orders: { type: "string" },
      customers: { type: "string" },
      collections: { type: "string" },
      "batch-size": { type: "string" },
      concurrency: { type: "string" },
      seed: { type: "string" },
      currency: { type: "string" },
      mode: { type: "string" },
      "api-url": { type: "string" },
      "org-id": { type: "string" },
      format: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) return { help: true };

  const options = resolveOptions({
    skus: parseIntArg("skus", values.skus),
    orders: parseIntArg("orders", values.orders),
    customers: parseIntArg("customers", values.customers),
    collections: parseIntArg("collections", values.collections),
    batchSize: parseIntArg("batch-size", values["batch-size"]),
    concurrency: parseIntArg("concurrency", values.concurrency),
    seed: parseIntArg("seed", values.seed),
    currency: values.currency,
    mode: values.mode as BenchmarkMode | undefined,
    apiUrl: values["api-url"],
    orgId: values["org-id"],
    format: values.format as ReportFormat | undefined,
  });

  return { help: false, options };
}

async function main(argv: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${usageText()}\n`);
    return 2;
  }

  if (parsed.help) {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }

  try {
    const report = await runMigrationBenchmark(parsed.options);
    process.stdout.write(
      parsed.options.format === "json" ? formatJsonReport(report) : formatMarkdownReport(report),
    );
    return 0;
  } catch (error) {
    process.stderr.write(`benchmark failed: ${(error as Error).message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
