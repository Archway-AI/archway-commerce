// Continuous Shopify -> Archway Commerce live shadow mirror.
//
// Two zero-side-effect ingestion paths that both feed existing governed Commerce importer routes via `runImport(..., { liveEvents: false })`:
//   1. `pollShopifyDelta`: strictly read-only Shopify Admin GraphQL delta polling filtered by `updated_at:>='{cursor}'` with a configurable
//      overlap window for eventual consistency. Requires zero mutations and zero webhook registrations on the live Shopify store.
//   2. `verifyShopifyMirrorWebhookHmac` + `mirrorShopifyWebhookEvent`: timing-safe HMAC-SHA256 verification and idempotent REST webhook
//      mapping (`orders/create`, `orders/updated`, `refunds/create`, `fulfillments/create`, `fulfillments/update`, `customers/create`,
//      `customers/update`, `products/update`, `products/create`).
import { createHmac, timingSafeEqual } from "node:crypto";
import { parseGid } from "../format.ts";
import { minorAsNumber, numberAsMinor, positiveMinor, sumMinor } from "../money/money.ts";
import type { Api } from "./api.ts";
import { readBulkJsonl } from "./bulk.ts";
import { emptyDrafts, parseMinor } from "./model.ts";
import type { AddressDraft, CustomerDraft, Drafts, MetafieldDraft, OrderDraft, ProductDraft, VariantDraft } from "./model.ts";
import { addUniqueWarning, normalizeImportedPhone } from "./phone.ts";
import { runImport } from "./run.ts";
import type { Item, Report, RunOptions } from "./run.ts";
import { ShopifyReadError } from "./shopify-api.ts";
import type { ShopifySource } from "./shopify-api.ts";

export type MirrorResource = "products" | "customers" | "orders";

export const MIRROR_RESOURCES: readonly MirrorResource[] = ["products", "customers", "orders"];

export type ShopifyMirrorCursors = Partial<Record<MirrorResource, string | null>>;

export type ShopifyMirrorCursorState = Record<MirrorResource, string | null>;

export type ShopifyMirrorSummary = {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  errors: number;
  pendingApproval: number;
};

export type ShopifyDeltaResourceResult = {
  fetched: number;
  queryFilter: string | null;
  highWatermark: string | null;
};

export type ShopifyDeltaPollOptions = {
  source: Pick<ShopifySource, "query">;
  api: Api;
  currency?: string;
  cursors?: ShopifyMirrorCursors;
  resources?: readonly MirrorResource[];
  /** Lookback overlap in seconds applied to non-null cursors for eventual consistency. Defaults to 60. */
  overlapSeconds?: number;
  /** Page size per GraphQL query (1..100). Defaults to 50. */
  pageSize?: number;
  /** Hard pagination cap per resource to guard against unbounded loops. Defaults to 200. */
  maxPages?: number;
  dryRun?: boolean;
  by?: string;
  /** Record a run row in `/imports`. Defaults to false so frequent shadow polls stay lightweight. */
  record?: boolean;
  /** Keep silent by default (`false`): zero customer emails, zero outbound webhooks, zero fulfillment/label calls. */
  liveEvents?: boolean;
  now?: () => Date;
  onProgress?: RunOptions["onProgress"];
};

export type ShopifyDeltaPollResult = {
  dryRun: boolean;
  currency: string;
  cursors: ShopifyMirrorCursorState;
  summary: ShopifyMirrorSummary;
  byResource: Record<MirrorResource, ShopifyDeltaResourceResult>;
  report: Report;
};

export type ShopifyMirrorWebhookTopic =
  | "orders/create"
  | "orders/updated"
  | "refunds/create"
  | "fulfillments/create"
  | "fulfillments/update"
  | "customers/create"
  | "customers/update"
  | "products/create"
  | "products/update";

export const SUPPORTED_WEBHOOK_TOPICS: ReadonlySet<string> = new Set<ShopifyMirrorWebhookTopic>([
  "orders/create",
  "orders/updated",
  "refunds/create",
  "fulfillments/create",
  "fulfillments/update",
  "customers/create",
  "customers/update",
  "products/create",
  "products/update",
]);

export type ShopifyMirrorWebhookOptions = {
  topic: string;
  payload?: unknown;
  rawBody?: string | Buffer;
  hmacHeader?: string | null;
  webhookSecret?: string;
  api: Api;
  currency: string;
  /** Optional read-only Shopify Admin GraphQL client used to hydrate parent orders for `refunds/create` and `fulfillments/*` webhooks. */
  source?: Pick<ShopifySource, "query">;
  dryRun?: boolean;
  by?: string;
  record?: boolean;
  /** Keep silent by default (`false`). */
  liveEvents?: boolean;
  onProgress?: RunOptions["onProgress"];
};

export type ShopifyMirrorWebhookResult = {
  topic: string;
  dryRun: boolean;
  summary: ShopifyMirrorSummary;
  report: Report;
};

export class ShopifyMirrorWebhookError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type JsonRecord = Record<string, unknown>;
type PageConnection<T> = { nodes?: T[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } };

const ADDRESS_FIELDS = "address1 address2 city company countryCodeV2 firstName lastName phone provinceCode zip";
const SHOP_MONEY = "shopMoney { amount currencyCode }";
const SETTLEMENT_MONEY = `${SHOP_MONEY} presentmentMoney { amount currencyCode }`;
const TAX_LINES = `taxLines { title rate priceSet { ${SHOP_MONEY} } }`;
const SHIPPING_LINE = `title originalPriceSet { ${SHOP_MONEY} } discountedPriceSet { ${SHOP_MONEY} } ${TAX_LINES}`;

const SHOP_CURRENCY_QUERY = "query MirrorShopCurrency { shop { currencyCode } }";

const PRODUCTS_DELTA_QUERY = `query MirrorProductsDelta($first: Int!, $cursor: String, $query: String) {
  products(first: $first, after: $cursor, sortKey: UPDATED_AT, query: $query) {
    nodes {
      id updatedAt handle title descriptionHtml vendor productType tags status isGiftCard
      seo { title description }
      category { id name fullName }
      variants(first: 100) {
        nodes {
          id sku price compareAtPrice taxable barcode inventoryPolicy inventoryQuantity
          image { url }
          selectedOptions { name value }
          inventoryItem { tracked requiresShipping measurement { weight { value unit } } }
        }
      }
      media(first: 100) {
        nodes { id __typename ... on MediaImage { alt image { url altText } } }
      }
      metafields(first: 100) {
        nodes { id namespace key type value }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

const CUSTOMERS_DELTA_QUERY = `query MirrorCustomersDelta($first: Int!, $cursor: String, $query: String) {
  customers(first: $first, after: $cursor, sortKey: UPDATED_AT, query: $query) {
    nodes {
      id updatedAt firstName lastName tags note taxExempt
      defaultEmailAddress { emailAddress marketingState marketingUpdatedAt }
      defaultPhoneNumber { phoneNumber smsMarketingConsent { state updatedAt } }
      defaultAddress { ${ADDRESS_FIELDS} }
      addressesV2(first: 50) {
        nodes { id ${ADDRESS_FIELDS} }
      }
      metafields(first: 100) {
        nodes { id namespace key type value }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

const ORDER_NODE_FIELDS = `
  id updatedAt name number email phone tags note currencyCode createdAt processedAt closedAt cancelledAt
  displayFinancialStatus displayFulfillmentStatus taxesIncluded sourceName
  customer { defaultEmailAddress { emailAddress } }
  billingAddress { ${ADDRESS_FIELDS} }
  shippingAddress { ${ADDRESS_FIELDS} }
  totalPriceSet { ${SETTLEMENT_MONEY} }
  currentTotalPriceSet { ${SHOP_MONEY} }
  subtotalPriceSet { ${SHOP_MONEY} }
  totalOutstandingSet { ${SHOP_MONEY} }
  totalTaxSet { ${SHOP_MONEY} }
  totalDiscountsSet { ${SHOP_MONEY} }
  totalShippingPriceSet { ${SHOP_MONEY} }
  ${TAX_LINES}
  discountCodes
  shippingLine { ${SHIPPING_LINE} }
  shippingLines(first: 25) { nodes { ${SHIPPING_LINE} } }
  transactions { id kind status gateway processedAt createdAt paymentId parentTransaction { id } amountSet { ${SETTLEMENT_MONEY} } }
  refunds {
    id createdAt note totalRefundedSet { ${SETTLEMENT_MONEY} }
    refundLineItems(first: 100) { nodes { lineItem { id } quantity restockType subtotalSet { ${SHOP_MONEY} } totalTaxSet { ${SHOP_MONEY} } } }
    refundShippingLines(first: 25) { nodes { subtotalAmountSet { ${SHOP_MONEY} } taxAmountSet { ${SHOP_MONEY} } } }
  }
  fulfillments {
    id status createdAt trackingInfo { company number url }
    fulfillmentLineItems(first: 100) { nodes { id quantity lineItem { id } } }
  }
  lineItems(first: 100) {
    nodes {
      id title variantTitle sku quantity requiresShipping isGiftCard
      originalUnitPriceSet { ${SHOP_MONEY} }
      totalDiscountSet { ${SHOP_MONEY} }
      discountAllocations { allocatedAmountSet { ${SHOP_MONEY} } }
      ${TAX_LINES}
    }
  }
  metafields(first: 100) {
    nodes { id namespace key type value }
  }
`;

const ORDERS_DELTA_QUERY = `query MirrorOrdersDelta($first: Int!, $cursor: String, $query: String) {
  orders(first: $first, after: $cursor, sortKey: UPDATED_AT, query: $query) {
    nodes { ${ORDER_NODE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const ORDER_BY_ID_QUERY = `query MirrorOrderById($id: ID!) {
  order(id: $id) { ${ORDER_NODE_FIELDS} }
}`;

export const MIRROR_GRAPHQL_QUERIES: Readonly<{
  shopCurrency: string;
  products: string;
  customers: string;
  orders: string;
  orderById: string;
}> = Object.freeze({
  shopCurrency: SHOP_CURRENCY_QUERY,
  products: PRODUCTS_DELTA_QUERY,
  customers: CUSTOMERS_DELTA_QUERY,
  orders: ORDERS_DELTA_QUERY,
  orderById: ORDER_BY_ID_QUERY,
});

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseIsoTimestamp(value: unknown, label: string): number {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty ISO 8601 timestamp`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${label} is not a valid ISO 8601 timestamp`);
  }
  return parsed;
}

function effectiveCursorFilter(cursor: string | null | undefined, overlapSeconds: number): string | null {
  if (!cursor) return null;
  const cursorMs = parseIsoTimestamp(cursor, "cursor");
  const effectiveMs = Math.max(0, cursorMs - overlapSeconds * 1000);
  return `updated_at:>='${new Date(effectiveMs).toISOString()}'`;
}

export function summarizeReport(report: Report): ShopifyMirrorSummary {
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let skipped = 0;
  let errors = 0;
  let pendingApproval = 0;
  for (const item of report.items) {
    if (item.action === "create") created++;
    else if (item.action === "update") updated++;
    else if (item.action === "unchanged") unchanged++;
    else if (item.action === "skip") skipped++;
    else if (item.action === "error") errors++;
    else if (item.action === "pending_approval") pendingApproval++;
  }
  return { created, updated, unchanged, skipped, errors, pendingApproval };
}

function resourceHasErrors(items: readonly Item[], resource: MirrorResource): boolean {
  const kinds: ReadonlySet<string> = resource === "products"
    ? new Set(["product", "productMetafield", "category"])
    : resource === "customers"
      ? new Set(["customer", "customerMetafield"])
      : new Set(["order"]);
  return items.some((item) => item.action === "error" && kinds.has(item.kind));
}

async function fetchDeltaNodes(
  source: Pick<ShopifySource, "query">,
  resource: MirrorResource,
  document: string,
  queryFilter: string | null,
  pageSize: number,
  maxPages: number,
): Promise<{ nodes: JsonRecord[]; highWatermark: string | null }> {
  const nodes: JsonRecord[] = [];
  let cursor: string | null = null;
  let maxUpdatedMs = -Infinity;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const variables: Record<string, unknown> = { first: pageSize, cursor, query: queryFilter };
    const response = await source.query<Record<string, PageConnection<JsonRecord> | null | undefined>>(document, variables);
    const connection = response?.[resource];
    if (!connection || !Array.isArray(connection.nodes)) {
      throw new ShopifyReadError(`Shopify delta response omitted ${resource} nodes`);
    }
    for (const node of connection.nodes) {
      if (!isRecord(node)) continue;
      nodes.push(node);
      if (typeof node.updatedAt === "string") {
        const ts = Date.parse(node.updatedAt);
        if (Number.isFinite(ts) && ts > maxUpdatedMs) maxUpdatedMs = ts;
      }
    }
    if (!connection.pageInfo?.hasNextPage) {
      return {
        nodes,
        highWatermark: Number.isFinite(maxUpdatedMs) ? new Date(maxUpdatedMs).toISOString() : null,
      };
    }
    const nextCursor = connection.pageInfo.endCursor ?? null;
    if (!nextCursor || nextCursor === cursor) {
      throw new ShopifyReadError(`Shopify delta pagination did not advance for ${resource}`);
    }
    cursor = nextCursor;
  }
  throw new ShopifyReadError(`Shopify delta pagination exceeded ${maxPages} pages for ${resource}`);
}

/**
 * Zero-touch read-only incremental delta poller.
 * Queries Shopify Admin GraphQL for products, customers, and orders updated since each resource's watermark cursor
 * (minus an overlap window for eventual consistency), converts them into Commerce importer drafts, and applies them
 * idempotently via `runImport` with `liveEvents: false` by default.
 */
export async function pollShopifyDelta(options: ShopifyDeltaPollOptions): Promise<ShopifyDeltaPollResult> {
  const overlapSeconds = options.overlapSeconds ?? 60;
  if (!Number.isFinite(overlapSeconds) || overlapSeconds < 0) {
    throw new Error("overlapSeconds must be a non-negative finite number");
  }
  const pageSize = Math.min(100, Math.max(1, Math.trunc(options.pageSize ?? 50)));
  const maxPages = Math.max(1, Math.trunc(options.maxPages ?? 200));
  const dryRun = options.dryRun === true;
  const pollStartedAt = (options.now ?? (() => new Date()))();
  const resources = options.resources?.length ? [...new Set(options.resources)] : [...MIRROR_RESOURCES];

  let currency = options.currency?.trim().toUpperCase() ?? "";
  if (!currency) {
    const shopInfo = await options.source.query<{ shop?: { currencyCode?: string } }>(SHOP_CURRENCY_QUERY, {});
    currency = shopInfo?.shop?.currencyCode?.trim().toUpperCase() ?? "";
    if (!currency) throw new ShopifyReadError("Shopify shop currencyCode is required for mirror polling");
  }

  const prevCursors: ShopifyMirrorCursorState = {
    products: options.cursors?.products ?? null,
    customers: options.cursors?.customers ?? null,
    orders: options.cursors?.orders ?? null,
  };
  for (const key of MIRROR_RESOURCES) {
    if (prevCursors[key]) parseIsoTimestamp(prevCursors[key], `cursors.${key}`);
  }

  const byResource: Record<MirrorResource, ShopifyDeltaResourceResult> = {
    products: { fetched: 0, queryFilter: null, highWatermark: null },
    customers: { fetched: 0, queryFilter: null, highWatermark: null },
    orders: { fetched: 0, queryFilter: null, highWatermark: null },
  };

  const queryByResource: Record<MirrorResource, string> = {
    products: PRODUCTS_DELTA_QUERY,
    customers: CUSTOMERS_DELTA_QUERY,
    orders: ORDERS_DELTA_QUERY,
  };

  const drafts = emptyDrafts();
  for (const resource of resources) {
    const queryFilter = effectiveCursorFilter(prevCursors[resource], overlapSeconds);
    const { nodes, highWatermark } = await fetchDeltaNodes(
      options.source,
      resource,
      queryByResource[resource],
      queryFilter,
      pageSize,
      maxPages,
    );
    byResource[resource] = { fetched: nodes.length, queryFilter, highWatermark };
    if (nodes.length > 0) {
      readBulkJsonl(nodes.map((node) => JSON.stringify(node)).join("\n"), currency, drafts);
    }
  }

  const report = await runImport(drafts, {
    api: options.api,
    dryRun,
    by: options.by ?? "shopify-live-mirror",
    shopCurrency: currency,
    format: "bulk_jsonl",
    record: options.record ?? false,
    liveEvents: options.liveEvents === true,
    onProgress: options.onProgress,
  });

  const nextCursors: ShopifyMirrorCursorState = { ...prevCursors };
  for (const resource of resources) {
    if (resourceHasErrors(report.items, resource)) continue;
    const prev = prevCursors[resource];
    const high = byResource[resource].highWatermark;
    if (high) {
      const prevMs = prev ? Date.parse(prev) : -Infinity;
      const highMs = Date.parse(high);
      if (highMs > prevMs) nextCursors[resource] = high;
    } else if (!prev) {
      nextCursors[resource] = pollStartedAt.toISOString();
    }
  }

  return {
    dryRun,
    currency,
    cursors: nextCursors,
    summary: summarizeReport(report),
    byResource,
    report,
  };
}

/**
 * Timing-safe verification of Shopify's `X-Shopify-Hmac-Sha256` webhook header (base64 HMAC-SHA256 of raw request bytes).
 * Fails closed whenever the secret or signature header is missing or malformed.
 */
export function verifyShopifyMirrorWebhookHmac(
  rawBody: string | Buffer,
  hmacHeader: string | null | undefined,
  secret: string | null | undefined,
): boolean {
  if (!secret || !secret.trim() || !hmacHeader || !hmacHeader.trim()) return false;
  const providedTrimmed = hmacHeader.trim();
  const provided = Buffer.from(providedTrimmed, "base64");
  // Reject non-canonical base64 payloads so malformed inputs cannot alias a valid digest.
  if (provided.length === 0 || provided.toString("base64") !== providedTrimmed) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

// ---- Webhook REST payload -> Commerce importer Drafts ------------------------------------------

function normalizeId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const gid = parseGid(trimmed);
  return gid ? gid.id : trimmed;
}

function webhookTags(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string").map((s) => s.trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function webhookAddress(raw: unknown): AddressDraft | null {
  if (!isRecord(raw)) return null;
  const address1 = text(raw.address1);
  const countryCode = text(raw.country_code ?? raw.countryCode ?? raw.countryCodeV2);
  if (!address1 || !countryCode) return null;
  return {
    address1,
    address2: text(raw.address2),
    city: text(raw.city),
    company: text(raw.company),
    countryCode: countryCode.toUpperCase(),
    firstName: text(raw.first_name ?? raw.firstName),
    lastName: text(raw.last_name ?? raw.lastName),
    phone: text(raw.phone),
    provinceCode: text(raw.province_code ?? raw.provinceCode),
    zip: text(raw.zip),
  };
}

function customerWebhookAddress(raw: unknown, warnings: string[]): AddressDraft | null {
  const draft = webhookAddress(raw);
  if (!draft) return null;
  const phone = normalizeImportedPhone(draft.phone, draft.countryCode);
  if (phone.dropped) addUniqueWarning(warnings, "omitted invalid address phone number");
  return { ...draft, phone: phone.phone };
}

function webhookMetafields(raw: unknown): MetafieldDraft[] {
  return asArray(raw).flatMap((m) => {
    const namespace = text(m.namespace);
    const key = text(m.key);
    if (!namespace || !key || m.value === undefined || m.value === null) return [];
    const value = typeof m.value === "string" ? m.value : JSON.stringify(m.value);
    return [{ namespace, key, type: text(m.type) ?? "single_line_text_field", value }];
  });
}

function shopAmount(value: unknown, fallback?: unknown): string | null {
  if (isRecord(value)) {
    const shopMoney = isRecord(value.shop_money) ? value.shop_money : isRecord(value.shopMoney) ? value.shopMoney : value;
    const amt = shopMoney.amount;
    if (typeof amt === "number") return String(amt);
    const s = text(amt);
    if (s !== null) return s;
  }
  if (typeof value === "number") return String(value);
  const direct = text(value);
  if (direct !== null) return direct;
  if (fallback !== undefined) return shopAmount(fallback);
  return null;
}

function presentmentAmount(value: unknown): { presentmentCurrency: string; presentmentAmountMinor: number } | Record<string, never> {
  if (!isRecord(value)) return {};
  const pm = isRecord(value.presentment_money) ? value.presentment_money : isRecord(value.presentmentMoney) ? value.presentmentMoney : null;
  if (!pm) return {};
  const currency = text(pm.currency_code ?? pm.currencyCode)?.toUpperCase();
  const amount = shopAmount(pm.amount);
  if (!currency || amount === null) return {};
  return { presentmentCurrency: currency, presentmentAmountMinor: parseMinor(amount, currency) };
}

function sumMinorNumbers(values: readonly number[]): number {
  return minorAsNumber(sumMinor(values.map((v) => BigInt(v))));
}

function mapCustomerWebhook(payload: JsonRecord): CustomerDraft | null {
  const email = text(payload.email)?.toLowerCase();
  if (!email) return null;
  const sourceId = normalizeId(payload.id);
  const warnings: string[] = [];
  const rawAddresses = [payload.default_address, ...asArray(payload.addresses)].map((entry) => customerWebhookAddress(entry, warnings));
  const addresses = rawAddresses.filter((addr, idx): addr is AddressDraft =>
    addr !== null && rawAddresses.findIndex((other) => other !== null && JSON.stringify(other) === JSON.stringify(addr)) === idx,
  );
  const defaultAddrObj = isRecord(payload.default_address) ? payload.default_address : null;
  const defaultCountry =
    text(defaultAddrObj?.country_code ?? defaultAddrObj?.countryCode ?? defaultAddrObj?.countryCodeV2)?.toUpperCase()
    ?? addresses[0]?.countryCode
    ?? null;
  const phoneResult = normalizeImportedPhone(text(payload.phone), defaultCountry);
  if (phoneResult.dropped) addUniqueWarning(warnings, "omitted invalid customer phone number");

  const emailConsent = isRecord(payload.email_marketing_consent) ? payload.email_marketing_consent : null;
  const rawState = text(emailConsent?.state)?.toUpperCase();
  let consent: CustomerDraft["consent"] = null;
  if (rawState === "SUBSCRIBED" || rawState === "UNSUBSCRIBED") {
    consent = {
      marketingState: rawState,
      consentUpdatedAt: text(emailConsent?.consent_updated_at ?? emailConsent?.opt_in_level_updated_at),
    };
  } else if (typeof payload.accepts_marketing === "boolean") {
    consent = {
      marketingState: payload.accepts_marketing ? "SUBSCRIBED" : "UNSUBSCRIBED",
      consentUpdatedAt: text(payload.accepts_marketing_updated_at),
    };
  }

  const smsConsent = isRecord(payload.sms_marketing_consent) ? payload.sms_marketing_consent : null;
  const smsState = text(smsConsent?.state)?.toUpperCase();
  const metafields = webhookMetafields(payload.metafields);

  return {
    ref: sourceId ?? email,
    sourceId,
    email,
    firstName: text(payload.first_name ?? payload.firstName),
    lastName: text(payload.last_name ?? payload.lastName),
    phone: phoneResult.phone,
    addresses,
    tags: webhookTags(payload.tags),
    note: payload.note === undefined ? undefined : text(payload.note),
    taxExempt: typeof payload.tax_exempt === "boolean" ? payload.tax_exempt : undefined,
    smsConsent: smsState ? { marketingState: smsState, consentUpdatedAt: text(smsConsent?.consent_updated_at) } : null,
    consent,
    ...(metafields.length ? { metafields } : {}),
    warnings,
  };
}

function weightToGrams(variant: JsonRecord): number | null {
  if (typeof variant.grams === "number" && Number.isFinite(variant.grams) && variant.grams >= 0) {
    return Math.round(variant.grams);
  }
  if (typeof variant.weight === "number" && Number.isFinite(variant.weight)) {
    const unit = (text(variant.weight_unit) ?? "g").toLowerCase();
    const factor = unit === "kg" || unit === "kilograms" ? 1000
      : unit === "oz" || unit === "ounces" ? 28.3495
        : unit === "lb" || unit === "pounds" ? 453.592
          : 1;
    return Math.round(variant.weight * factor);
  }
  return null;
}

function mapProductStatus(status: unknown): ProductDraft["status"] {
  const upper = String(status ?? "ACTIVE").toUpperCase();
  if (upper === "ACTIVE") return "active";
  if (upper === "ARCHIVED") return "archived";
  if (upper === "UNLISTED") return "unlisted";
  return "draft";
}

function mapProductWebhook(payload: JsonRecord, currency: string): ProductDraft {
  const handle = text(payload.handle)?.toLowerCase();
  const title = text(payload.title);
  if (!handle || !title) throw new ShopifyMirrorWebhookError(400, "Shopify product webhook payload requires handle and title");

  const optionNames = asArray(payload.options)
    .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))
    .map((o, idx) => text(o.name) ?? `Option ${idx + 1}`);

  const images = asArray(payload.images);
  const imageById = new Map<string, string>();
  for (const img of images) {
    const id = normalizeId(img.id);
    const src = text(img.src ?? img.url);
    if (id && src) imageById.set(id, src);
  }

  const variants: VariantDraft[] = asArray(payload.variants).map((v) => {
    const opts: { name: string; value: string }[] = [];
    for (const [idx, key] of (["option1", "option2", "option3"] as const).entries()) {
      const val = text(v[key]);
      if (val !== null) opts.push({ name: optionNames[idx] ?? `Option ${idx + 1}`, value: val });
    }
    const imageId = normalizeId(v.image_id);
    const compareAt = shopAmount(v.compare_at_price);
    const inventoryManagement = text(v.inventory_management);
    return {
      sourceId: normalizeId(v.id),
      sku: text(v.sku),
      options: opts.length ? opts : [{ name: "Title", value: "Default Title" }],
      priceMinor: parseMinor(shopAmount(v.price) ?? "0", currency),
      compareAtMinor: compareAt !== null ? parseMinor(compareAt, currency) : null,
      barcode: text(v.barcode),
      weightGrams: weightToGrams(v),
      taxable: v.taxable !== false,
      requiresShipping: v.requires_shipping !== false,
      inventoryPolicy: String(v.inventory_policy ?? "deny").toUpperCase() === "CONTINUE" ? "continue" : "deny",
      inventoryTracked: inventoryManagement !== null,
      onHand: typeof v.inventory_quantity === "number" ? Math.max(0, v.inventory_quantity) : null,
      imageSrc: (imageId ? imageById.get(imageId) : null) ?? text(v.image_src),
    };
  });

  const media = images
    .map((img) => ({ src: text(img.src ?? img.url), alt: text(img.alt) }))
    .filter((img): img is { src: string; alt: string | null } => img.src !== null);

  return {
    ref: handle,
    sourceId: normalizeId(payload.id),
    handle,
    title,
    descriptionHtml: typeof payload.body_html === "string" ? payload.body_html : typeof payload.descriptionHtml === "string" ? payload.descriptionHtml : "",
    vendor: text(payload.vendor) ?? "",
    productType: text(payload.product_type ?? payload.productType) ?? "",
    tags: webhookTags(payload.tags) ?? [],
    status: mapProductStatus(payload.status),
    seoTitle: null,
    seoDescription: null,
    variants,
    media,
    metafields: webhookMetafields(payload.metafields),
    warnings: variants.length ? [] : ["Shopify product webhook contained no variants"],
  };
}

function mapFinancialStatus(value: unknown): string {
  const status = String(value ?? "PENDING").toUpperCase().replace(/[\s-]+/g, "_");
  const known = ["PENDING", "AUTHORIZED", "PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED", "REFUNDED", "VOIDED", "EXPIRED"];
  if (!known.includes(status)) {
    throw new ShopifyMirrorWebhookError(400, `Unsupported Shopify financial_status: ${status}`);
  }
  return status;
}

function mapFulfillmentStatus(value: unknown): "success" | "cancelled" | "failure" {
  const upper = String(value ?? "SUCCESS").toUpperCase();
  if (upper === "CANCELLED") return "cancelled";
  if (upper === "FAILURE" || upper === "ERROR") return "failure";
  return "success";
}

function mapRestockType(value: unknown): "RETURN" | "CANCEL" | "NO_RESTOCK" {
  const upper = String(value ?? "NO_RESTOCK").toUpperCase();
  if (upper === "RETURN") return "RETURN";
  if (upper === "CANCEL") return "CANCEL";
  return "NO_RESTOCK";
}

function mapOrderWebhook(
  payload: JsonRecord,
  fallbackCurrency: string,
  extra?: { refund?: JsonRecord; fulfillment?: JsonRecord },
): OrderDraft {
  const sourceId = normalizeId(payload.id);
  if (!sourceId) throw new ShopifyMirrorWebhookError(400, "Shopify order webhook payload requires id");
  const currency = (text(payload.currency) ?? fallbackCurrency).toUpperCase();
  const parseAmt = (value: unknown, fallback?: unknown): number | undefined => {
    const amt = shopAmount(value, fallback);
    return amt === null ? undefined : parseMinor(amt, currency);
  };

  const total = parseAmt(payload.total_price_set, payload.total_price);
  if (total === undefined) throw new ShopifyMirrorWebhookError(400, "Shopify order webhook payload requires total_price");

  const mapTaxLines = (raw: unknown) =>
    asArray(raw).map((tax) => ({
      title: typeof tax.title === "string" ? tax.title : "",
      rate: typeof tax.rate === "number" ? tax.rate : null,
      amountMinor: parseAmt(tax.price_set, tax.price) ?? 0,
    }));

  const rawLines = asArray(payload.line_items);
  if (!rawLines.length) throw new ShopifyMirrorWebhookError(400, "Shopify order webhook payload requires line_items");

  const indexOfLine = new Map<string, number>();
  const lineItems = rawLines.map((line, index) => {
    const lineId = normalizeId(line.id);
    if (lineId) indexOfLine.set(lineId, index);
    const taxes = mapTaxLines(line.tax_lines);
    const allocations = asArray(line.discount_allocations);
    const discount = allocations.length > 0
      ? sumMinorNumbers(allocations.map((a) => parseAmt(a.amount_set, a.amount) ?? 0))
      : parseAmt(line.total_discount_set, line.total_discount);
    const taxTotal = taxes.length ? sumMinorNumbers(taxes.map((t) => t.amountMinor)) : undefined;
    return {
      title: text(line.title ?? line.name) ?? "Item",
      variantTitle: text(line.variant_title),
      sku: text(line.sku),
      quantity: Number(line.quantity ?? 1),
      priceMinor: parseAmt(line.price_set, line.price) ?? 0,
      ...(discount !== undefined ? { discountMinor: discount } : {}),
      ...(taxes.length ? { taxLines: taxes, taxMinor: taxTotal } : {}),
      requiresShipping: line.requires_shipping !== false,
      sourceId: lineId ?? undefined,
      ...(typeof line.gift_card === "boolean" ? { isGiftCard: line.gift_card } : {}),
    };
  });

  const rawFulfillments = [...asArray(payload.fulfillments)];
  if (extra?.fulfillment) {
    const fId = normalizeId(extra.fulfillment.id);
    const existingIdx = fId ? rawFulfillments.findIndex((f) => normalizeId(f.id) === fId) : -1;
    if (existingIdx >= 0) rawFulfillments[existingIdx] = extra.fulfillment;
    else rawFulfillments.push(extra.fulfillment);
  }
  const fulfillments = rawFulfillments.flatMap((f) => {
    const fId = normalizeId(f.id);
    if (!fId) return [];
    const items = asArray(f.line_items).flatMap((li) => {
      const idx = indexOfLine.get(normalizeId(li.id) ?? "");
      return idx === undefined ? [] : [{ lineIndex: idx, quantity: Number(li.quantity ?? 1) }];
    });
    return [{
      sourceId: fId,
      status: mapFulfillmentStatus(f.status),
      trackingCompany: text(f.tracking_company),
      trackingNumber: text(f.tracking_number),
      trackingUrl: text(f.tracking_url),
      createdAt: text(f.created_at) ?? undefined,
      lineItems: items,
    }];
  });

  const rawRefunds = [...asArray(payload.refunds)];
  if (extra?.refund) {
    const rId = normalizeId(extra.refund.id);
    const existingIdx = rId ? rawRefunds.findIndex((r) => normalizeId(r.id) === rId) : -1;
    if (existingIdx >= 0) rawRefunds[existingIdx] = extra.refund;
    else rawRefunds.push(extra.refund);
  }
  const refunds = rawRefunds.flatMap((r) => {
    const rId = normalizeId(r.id);
    if (!rId) return [];
    const refundTransactions = asArray(r.transactions).filter(
      (tx) => String(tx.kind ?? "refund").toLowerCase() === "refund" && String(tx.status ?? "success").toLowerCase() === "success",
    );
    const refundLineItems = asArray(r.refund_line_items).flatMap((rl) => {
      const idx = indexOfLine.get(normalizeId(rl.line_item_id ?? (isRecord(rl.line_item) ? rl.line_item.id : undefined)) ?? "");
      if (idx === undefined) return [];
      return [{
        lineIndex: idx,
        quantity: Number(rl.quantity ?? 0),
        subtotalMinor: parseAmt(rl.subtotal_set, rl.subtotal) ?? 0,
        taxMinor: parseAmt(rl.total_tax_set, rl.total_tax) ?? 0,
        restockType: mapRestockType(rl.restock_type),
      }];
    });
    const txAmount = refundTransactions.length > 0
      ? sumMinorNumbers(refundTransactions.map((tx) => parseAmt(tx.amount) ?? 0))
      : sumMinorNumbers(refundLineItems.flatMap((rl) => [rl.subtotalMinor, rl.taxMinor]));
    return [{
      sourceId: rId,
      amountMinor: txAmount,
      note: text(r.note),
      createdAt: text(r.created_at) ?? undefined,
      ...(refundLineItems.length ? { lineItems: refundLineItems } : {}),
    }];
  });

  const shippingLines = asArray(payload.shipping_lines).map((ship) => ({
    title: typeof ship.title === "string" ? ship.title : "",
    priceMinor: parseAmt(ship.price_set, ship.price) ?? 0,
    discountedPriceMinor: parseAmt(ship.discounted_price_set, ship.discounted_price),
    taxLines: mapTaxLines(ship.tax_lines),
  }));

  const shippingTotal = parseAmt(payload.total_shipping_price_set)
    ?? (shippingLines.length ? sumMinorNumbers(shippingLines.map((s) => s.discountedPriceMinor ?? s.priceMinor)) : 0);

  const discountCodes = Array.isArray(payload.discount_codes)
    ? payload.discount_codes.map((entry) => (typeof entry === "string" ? entry.trim() : isRecord(entry) ? text(entry.code) ?? "" : "")).filter(Boolean)
    : [];

  const customerRecord = isRecord(payload.customer) ? payload.customer : null;
  const email = text(payload.email ?? payload.contact_email ?? customerRecord?.email)?.toLowerCase() ?? null;
  const { presentmentCurrency, presentmentAmountMinor: presentmentTotalMinor } = presentmentAmount(payload.total_price_set);

  const rawOutstanding = parseAmt(payload.total_outstanding);
  const body: Record<string, unknown> = {
    sourceIdentifier: sourceId,
    name: text(payload.name) ?? undefined,
    email,
    phone: text(payload.phone),
    currency,
    processedAt: text(payload.processed_at ?? payload.created_at) ?? new Date().toISOString(),
    financialStatus: mapFinancialStatus(payload.financial_status),
    ...(typeof payload.taxes_included === "boolean" ? { taxesIncluded: payload.taxes_included } : {}),
    fulfillmentStatus: text(payload.fulfillment_status)?.toUpperCase() ?? undefined,
    cancelledAt: text(payload.cancelled_at),
    closedAt: text(payload.closed_at),
    note: text(payload.note),
    tags: webhookTags(payload.tags) ?? [],
    lineItems,
    fulfillments,
    refunds,
    totalMinor: total,
    // Shopify returns negative total_outstanding when a paid order is edited downward before issuing a refund; clamp to 0 owed.
    outstandingMinor: rawOutstanding === undefined ? undefined : minorAsNumber(positiveMinor(numberAsMinor(rawOutstanding))),
    currentTotalMinor: parseAmt(payload.current_total_price_set, payload.current_total_price),
    presentmentCurrency,
    presentmentTotalMinor,
    ...(parseAmt(payload.subtotal_price_set, payload.subtotal_price) !== undefined
      ? { subtotalMinor: parseAmt(payload.subtotal_price_set, payload.subtotal_price) }
      : {}),
    shippingMinor: shippingTotal,
    taxMinor: parseAmt(payload.total_tax_set, payload.total_tax) ?? 0,
    discountMinor: parseAmt(payload.total_discounts_set, payload.total_discounts) ?? 0,
    shippingTitle: shippingLines[0]?.title,
    shippingLines,
    taxLines: mapTaxLines(payload.tax_lines),
    discountCodes,
    shippingAddress: webhookAddress(payload.shipping_address),
    billingAddress: webhookAddress(payload.billing_address),
    ...(text(payload.source_name) ? { sourceName: text(payload.source_name) } : {}),
  };

  const orderNumber = typeof payload.order_number === "number" ? payload.order_number : typeof payload.number === "number" ? payload.number : undefined;
  const nameDigits = /\d+/.exec(String(payload.name ?? ""));
  if (typeof orderNumber === "number" && Number.isInteger(orderNumber) && orderNumber > 0) body.number = orderNumber;
  else if (nameDigits) body.number = Number(nameDigits[0]);

  const metafields = webhookMetafields(payload.metafields);
  return {
    ref: String(payload.name ?? sourceId),
    body,
    ...(metafields.length ? { metafields } : {}),
    warnings: [],
  };
}

/**
 * Pure mapper converting a Shopify REST webhook payload into Commerce importer `Drafts`.
 * For `refunds/create` and `fulfillments/create|update` without an embedded `order` object, callers can pass a read-only
 * `ShopifySource` to `mirrorShopifyWebhookEvent` to hydrate the parent order via Admin GraphQL.
 */
export function mapShopifyWebhookToDrafts(topic: string, payload: unknown, currency: string): Drafts {
  const normalizedTopic = topic.trim().toLowerCase();
  if (!SUPPORTED_WEBHOOK_TOPICS.has(normalizedTopic)) {
    throw new ShopifyMirrorWebhookError(400, `Unsupported Shopify mirror webhook topic: ${topic}`);
  }
  if (!isRecord(payload)) {
    throw new ShopifyMirrorWebhookError(400, "Shopify webhook payload must be a JSON object");
  }
  const upperCurrency = currency.trim().toUpperCase();
  const drafts = emptyDrafts();

  if (normalizedTopic === "customers/create" || normalizedTopic === "customers/update") {
    const draft = mapCustomerWebhook(payload);
    if (draft) drafts.customers.push(draft);
    else drafts.skips.push({ kind: "customer", ref: normalizeId(payload.id) ?? "unknown customer", reason: "Shopify webhook provides no email and Archway requires one" });
    return drafts;
  }

  if (normalizedTopic === "products/create" || normalizedTopic === "products/update") {
    drafts.products.push(mapProductWebhook(payload, upperCurrency));
    return drafts;
  }

  if (normalizedTopic === "orders/create" || normalizedTopic === "orders/updated") {
    drafts.orders.push(mapOrderWebhook(payload, upperCurrency));
    return drafts;
  }

  if (normalizedTopic === "refunds/create") {
    if (isRecord(payload.order)) {
      drafts.orders.push(mapOrderWebhook(payload.order, upperCurrency, { refund: payload }));
      return drafts;
    }
    if (Array.isArray(payload.line_items) && payload.total_price !== undefined) {
      drafts.orders.push(mapOrderWebhook(payload, upperCurrency));
      return drafts;
    }
    const orderId = normalizeId(payload.order_id);
    drafts.skips.push({
      kind: "order",
      ref: orderId ?? normalizeId(payload.id) ?? "unknown refund",
      reason: "Standalone refunds/create webhook requires a read-only ShopifySource or embedded order payload",
    });
    return drafts;
  }

  if (normalizedTopic === "fulfillments/create" || normalizedTopic === "fulfillments/update") {
    if (isRecord(payload.order)) {
      drafts.orders.push(mapOrderWebhook(payload.order, upperCurrency, { fulfillment: payload }));
      return drafts;
    }
    if (Array.isArray(payload.line_items) && payload.total_price !== undefined) {
      drafts.orders.push(mapOrderWebhook(payload, upperCurrency));
      return drafts;
    }
    const orderId = normalizeId(payload.order_id);
    drafts.skips.push({
      kind: "order",
      ref: orderId ?? normalizeId(payload.id) ?? "unknown fulfillment",
      reason: `Standalone ${normalizedTopic} webhook requires a read-only ShopifySource or embedded order payload`,
    });
    return drafts;
  }

  return drafts;
}

/**
 * Verifies optional HMAC-SHA256 webhook signature, maps a live Shopify webhook payload into Commerce importer drafts
 * (hydrating parent orders via read-only GraphQL when `source` is provided for `refunds/create` or `fulfillments/*`),
 * and applies the drafts idempotently with `liveEvents: false` by default.
 */
export async function mirrorShopifyWebhookEvent(options: ShopifyMirrorWebhookOptions): Promise<ShopifyMirrorWebhookResult> {
  const normalizedTopic = options.topic.trim().toLowerCase();
  if (!SUPPORTED_WEBHOOK_TOPICS.has(normalizedTopic)) {
    throw new ShopifyMirrorWebhookError(400, `Unsupported Shopify mirror webhook topic: ${options.topic}`);
  }

  if (options.webhookSecret !== undefined || options.hmacHeader !== undefined) {
    if (options.rawBody === undefined) {
      throw new ShopifyMirrorWebhookError(400, "rawBody is required when verifying X-Shopify-Hmac-Sha256");
    }
    if (!verifyShopifyMirrorWebhookHmac(options.rawBody, options.hmacHeader, options.webhookSecret)) {
      throw new ShopifyMirrorWebhookError(401, "Invalid Shopify webhook HMAC signature");
    }
  }

  let payload: unknown = options.payload;
  if (payload === undefined) {
    if (options.rawBody === undefined) {
      throw new ShopifyMirrorWebhookError(400, "Either payload or rawBody is required");
    }
    try {
      payload = JSON.parse(typeof options.rawBody === "string" ? options.rawBody : options.rawBody.toString("utf8"));
    } catch {
      throw new ShopifyMirrorWebhookError(400, "Shopify webhook body is not valid JSON");
    }
  }

  const upperCurrency = options.currency.trim().toUpperCase();
  let drafts: Drafts;
  const isChildOrderTopic = normalizedTopic === "refunds/create" || normalizedTopic === "fulfillments/create" || normalizedTopic === "fulfillments/update";
  const orderId = isRecord(payload) ? normalizeId(payload.order_id) : null;

  if (isChildOrderTopic && options.source && orderId && !(isRecord(payload) && isRecord(payload.order))) {
    const response = await options.source.query<{ order?: JsonRecord | null }>(ORDER_BY_ID_QUERY, { id: `gid://shopify/Order/${orderId}` });
    drafts = emptyDrafts();
    if (response?.order && isRecord(response.order)) {
      readBulkJsonl(JSON.stringify(response.order), upperCurrency, drafts);
    } else {
      drafts.skips.push({ kind: "order", ref: orderId, reason: "Shopify order not found during webhook hydration" });
    }
  } else {
    drafts = mapShopifyWebhookToDrafts(normalizedTopic, payload, upperCurrency);
  }

  const dryRun = options.dryRun === true;
  const report = await runImport(drafts, {
    api: options.api,
    dryRun,
    by: options.by ?? "shopify-webhook-mirror",
    shopCurrency: upperCurrency,
    format: "bulk_jsonl",
    record: options.record ?? false,
    liveEvents: options.liveEvents === true,
    onProgress: options.onProgress,
  });

  return {
    topic: normalizedTopic,
    dryRun,
    summary: summarizeReport(report),
    report,
  };
}
