import { setTimeout } from "node:timers/promises";
import { inboundGid, parseGid } from "../format.ts";
import { readBulkJsonl, refundDetail } from "./bulk.ts";
import { preferLocationInventory } from "./files.ts";
import { emptyDrafts, parseMinor } from "./model.ts";
import type { Drafts } from "./model.ts";

type JsonObject = Record<string, unknown>;
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
type OperationData = { status: string; url?: string | null; errorCode?: string | null };

export interface ShopifySource {
  bulk(query: string): Promise<string>;
  storefront?<T>(query: string): Promise<T>;
  query<T>(query: string, variables: JsonObject): Promise<T>;
}

export class ShopifyReadError extends Error {
  readonly accessDenied: boolean;
  constructor(message: string, accessDenied = false) {
    super(message);
    this.accessDenied = accessDenied;
  }
}

export function shopifyDomain(value: string): string {
  const domain = value.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(domain)) {
    throw new Error("Shop domain must be a myshopify.com hostname");
  }
  return domain;
}

// https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries
// Start a query operation and poll its own ID. The Shopify mutation only schedules a read operation.
const BULK_START = `mutation ImportBulkRead($query: String!) {
  bulkOperationRunQuery(query: $query) { bulkOperation { id } userErrors { field message } }
}`;
const BULK_STATUS = `query ImportBulkStatus($id: ID!) { bulkOperation(id: $id) { status url errorCode } }`;

export type ShopifyAuth = string | { clientId: string; clientSecret: string };

const credential = (value: unknown): value is string => typeof value === "string" && !!value && value.length <= 1024 && !/\s/.test(value);

/** The import job, profile preview and CLI share the same choice of credentials. */
export function shopifyAuth({ accessToken, clientId, clientSecret }: { accessToken?: unknown; clientId?: unknown; clientSecret?: unknown }): ShopifyAuth {
  if (accessToken === undefined && credential(clientId) && credential(clientSecret)) return { clientId, clientSecret };
  if (typeof accessToken === "string" && credential(accessToken.trim()) && clientId === undefined && clientSecret === undefined) return accessToken.trim();
  throw new ShopifyReadError("Provide one Shopify Admin access token or both client credentials");
}

type Grant = { token: string; expiresAtMs: number };

/** Each source is tied to one shop and one credential. Overlapping reads share one in-flight grant. */
function grantsFor(domain: string, auth: ShopifyAuth, fetcher: Fetcher, now: () => number) {
  if (typeof auth === "string") {
    if (!auth.trim()) throw new ShopifyReadError("Shopify Admin access token is required");
    return async () => ({ token: auth, expiresAtMs: Infinity });
  }
  const { clientId, clientSecret } = auth;
  if (!credential(clientId) || !credential(clientSecret)) throw new ShopifyReadError("Shopify client credentials are required");
  let cached: Grant | undefined;
  let pending: Promise<Grant> | undefined;
  async function exchange() {
    const requestedAt = now();
    try {
      const response = await fetcher(`https://${domain}/admin/oauth/access_token`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
      });
      if (response.ok) {
        const { access_token: token, expires_in: seconds } = await response.json() as { access_token?: unknown; expires_in?: unknown };
        if (credential(token) && typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0) {
          cached = { token, expiresAtMs: requestedAt + seconds * 1000 };
          return cached;
        }
      }
    } catch {
      // Network and parsing errors may contain details from the credential exchange.
    }
    throw new ShopifyReadError("Could not authorize the Shopify import");
  }
  return async (rejected?: Grant): Promise<Grant> => {
    if (cached && cached !== rejected && cached.expiresAtMs - now() >= 60_000) return cached;
    if (cached === rejected) cached = undefined;
    pending ??= exchange().finally(() => { pending = undefined; });
    return pending;
  };
}

export function shopifySource(
  shopDomain: string, auth: ShopifyAuth, options: { fetcher?: Fetcher; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): ShopifySource {
  const domain = shopifyDomain(shopDomain);
  const endpoint = `https://${domain}/admin/api/2026-10/graphql.json`;
  const fetcher = options.fetcher ?? fetch;
  const grantFor = grantsFor(domain, auth, fetcher, options.now ?? Date.now);
  const sleep = options.sleep ?? ((ms: number) => setTimeout(ms));

  const query = async <T>(document: string, variables: JsonObject): Promise<T> => {
    let rejected: Grant | undefined;
    for (let attempt = 0; attempt < 6; attempt++) {
      const grant = await grantFor(rejected);
      let response: Response;
      try {
        response = await fetcher(endpoint, {
          method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": grant.token },
          body: JSON.stringify({ query: document, variables }), redirect: "error", signal: AbortSignal.timeout(60_000),
        });
      } catch {
        throw new ShopifyReadError("Could not reach Shopify Admin");
      }
      if (response.status === 401) {
        if (typeof auth === "string" || rejected) throw new ShopifyReadError("Shopify rejected the Admin token");
        rejected = grant;
        attempt--; // An expired grant gets one retry, independently of the throttle budget.
        continue;
      }
      if (response.status === 403) throw new ShopifyReadError("Shopify refused permission to read this resource", true);
      if (response.status === 429) {
        await response.body?.cancel();
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (!response.ok) throw new ShopifyReadError(`Shopify Admin returned HTTP ${response.status}`);
      const envelope = await response.json().catch(() => null) as { data?: T; errors?: { extensions?: { code?: string } }[] } | null;
      if (envelope?.errors?.some((error) => error.extensions?.code === "THROTTLED")) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (envelope?.errors?.some((error) => error.extensions?.code === "ACCESS_DENIED")) {
        throw new ShopifyReadError("Shopify refused permission to read this resource", true);
      }
      if (!envelope?.data || envelope.errors?.length) throw new ShopifyReadError("Shopify rejected the import query");
      return envelope.data;
    }
    throw new ShopifyReadError("Shopify Admin rate limit did not clear");
  };

  return {
    query,
    // Brand is a Storefront Shop field. This optional public read must never carry an Admin credential.
    async storefront<T>(document: string): Promise<T> {
      try {
        const res = await fetcher(`https://${domain}/api/2026-10/graphql.json`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: document }),
          redirect: "error", signal: AbortSignal.timeout(30_000),
        });
        const envelope = res.ok ? await res.json() as { data?: T; errors?: unknown[] } : null;
        if (envelope?.data && !envelope.errors?.length) return envelope.data;
      } catch {
        // Never pass a transport error or response body to the job report.
      }
      throw new ShopifyReadError("Shopify Storefront brand is unavailable", true);
    },
    async bulk(document) {
      const start = await query<{ bulkOperationRunQuery: { bulkOperation: { id: string } | null; userErrors: { message: string }[] } }>(BULK_START, { query: document });
      const operation = start.bulkOperationRunQuery;
      const id = operation.bulkOperation?.id;
      if (!id || operation.userErrors.length) {
        const accessDenied = operation.userErrors.some(({ message }) => /access denied|permission|access scope|not authorized/i.test(message));
        throw new ShopifyReadError(accessDenied ? "Shopify refused permission to read this resource" : "Shopify rejected the bulk import query", accessDenied);
      }
      const deadline = Date.now() + 24 * 60 * 60 * 1000;
      while (Date.now() < deadline) {
        const { bulkOperation: state } = await query<{ bulkOperation: OperationData | null }>(BULK_STATUS, { id });
        if (!state) throw new ShopifyReadError("Shopify bulk operation disappeared");
        if (state.status === "COMPLETED") {
          if (!state.url) return "";
          // Shopify's documented bulk result URLs use Google Cloud Storage. Send the credential only to the Admin endpoint.
          const url = URL.parse(state.url);
          const allowedHost = url?.hostname === "storage.googleapis.com" || url?.hostname.endsWith(".storage.googleapis.com");
          if (!url || !allowedHost || url.protocol !== "https:" || url.port || url.username || url.password) {
            throw new ShopifyReadError("Shopify returned an invalid bulk download URL");
          }
          try {
            const download = await fetcher(url.toString(), { signal: AbortSignal.timeout(15 * 60_000), redirect: "error" });
            if (!download.ok) throw new Error("download failed");
            return await download.text();
          } catch {
            throw new ShopifyReadError("Could not download the completed Shopify bulk result");
          }
        }
        if (!["CREATED", "RUNNING", "CANCELING"].includes(state.status)) {
          const denied = state.errorCode === "ACCESS_DENIED";
          throw new ShopifyReadError(denied ? "Shopify refused permission to read this resource" : "Shopify bulk operation ended without a complete result", denied);
        }
        await sleep(2000);
      }
      throw new ShopifyReadError("Shopify bulk operation did not finish within 24 hours");
    },
  };
}

const edges = (fields: string) => `{ edges { node { ${fields} } } }`;
const image = "url altText width height";
const address = "address1 address2 city company countryCodeV2 firstName lastName phone provinceCode zip";
const money = "shopMoney { amount currencyCode }";
const settlement = `${money} presentmentMoney { amount currencyCode }`;
const taxes = `taxLines { title rate priceSet { ${money} } }`;
const shipment = `title originalPriceSet { ${money} } discountedPriceSet { ${money} } ${taxes}`;
const adjustment = "{ __typename ... on MoneyV2 { amount currencyCode } ... on SellingPlanPricingPolicyPercentageValue { percentage } }";
const pricePolicy = `adjustmentType adjustmentValue ${adjustment}`;
const planFields = `id name description options position billingPolicy { ... on SellingPlanRecurringBillingPolicy { interval intervalCount } }
  deliveryPolicy { ... on SellingPlanRecurringDeliveryPolicy { interval intervalCount } }
  pricingPolicies { ... on SellingPlanFixedPricingPolicy { ${pricePolicy} } ... on SellingPlanRecurringPricingPolicy { afterCycle ${pricePolicy} } }`;
const menuItem = "title type resourceId url tags";
const discountCommon = `title status startsAt endsAt discountClasses combinesWith { productDiscounts orderDiscounts shippingDiscounts }
  context { __typename }`;
const minimumRequirement = `minimumRequirement {
  ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount currencyCode } }
  ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
}`;
const discountOneTime = "appliesOnOneTimePurchase appliesOnSubscription";
const discountBasic = `${discountCommon} ${minimumRequirement}
  customerGets { ${discountOneTime} items { __typename }
    value { __typename ... on DiscountPercentage { percentage } ... on DiscountAmount { amount { amount currencyCode } appliesOnEachItem } }
  }`;
const discountShipping = `${discountCommon} ${minimumRequirement} ${discountOneTime}
  destinationSelection { __typename } maximumShippingPrice { amount currencyCode }`;
const discountBuyGet = `${discountCommon} usesPerOrderLimit
  customerBuys { isOneTimePurchase items { __typename } value { ... on DiscountQuantity { quantity } } }
  customerGets { ${discountOneTime} items { __typename }
    value { ... on DiscountOnQuantity { quantity { quantity } effect { ... on DiscountPercentage { percentage } } } }
  }`;
const discountTypes = [
  ["DiscountCodeBasic", discountBasic], ["DiscountAutomaticBasic", discountBasic],
  ["DiscountCodeFreeShipping", discountShipping], ["DiscountAutomaticFreeShipping", discountShipping],
  ["DiscountCodeBxgy", discountBuyGet], ["DiscountAutomaticBxgy", discountBuyGet],
] as const;
const discountFragments = discountTypes.map(([type, fields]) =>
  `... on ${type} { ${fields} ${type.startsWith("DiscountCode") ? "appliesOncePerCustomer usageLimit" : ""} }`,
).join("\n");
const collectionFields = `id handle title descriptionHtml sortOrder seo { title description } image { ${image} }
  ruleSet { appliedDisjunctively rules { column relation condition } } products ${edges("id handle")}`;
const metaobjectFields = "id type handle capabilities { publishable { status } } fields { key value }";
const planGroupFields = `id merchantCode name appId options sellingPlans ${edges(planFields)}
  products ${edges("id handle")} productVariants ${edges("id")}`;

// Shopify bulk connection nodes implement Node.
const bulkReads = [
  { kind: "products", fields: `id handle title descriptionHtml vendor productType tags status isGiftCard seo { title description } category { id name fullName }
    variants ${edges(`id sku price compareAtPrice taxable barcode inventoryPolicy inventoryQuantity
      image { url } selectedOptions { name value } inventoryItem { tracked requiresShipping measurement { weight { value unit } } }`)}
    media ${edges("id __typename ... on MediaImage { alt image { url altText } }")}
    metafields ${edges("id namespace key type value")}` },
  { kind: "collections", fields: collectionFields },
  { kind: "customers", fields: `id firstName lastName tags note taxExempt defaultEmailAddress { emailAddress marketingState marketingUpdatedAt }
    defaultPhoneNumber { phoneNumber smsMarketingConsent { state updatedAt } }
    defaultAddress { ${address} } addressesV2 ${edges(`id ${address}`)}
    metafields ${edges("id namespace key type value")}` },
  { kind: "orders", fields: `id name number email phone tags note currencyCode createdAt processedAt closedAt cancelledAt displayFinancialStatus displayFulfillmentStatus taxesIncluded sourceName
    customer { defaultEmailAddress { emailAddress } } billingAddress { ${address} } shippingAddress { ${address} }
    totalPriceSet { ${settlement} } currentTotalPriceSet { ${money} } subtotalPriceSet { ${money} } totalOutstandingSet { ${money} } totalTaxSet { ${money} } totalDiscountsSet { ${money} } totalShippingPriceSet { ${money} }
    ${taxes} discountCodes shippingLine { ${shipment} }
    transactions { id kind status gateway processedAt createdAt paymentId parentTransaction { id } amountSet { ${settlement} } }
    refunds { id createdAt note totalRefundedSet { ${settlement} } }
    fulfillments { id status createdAt trackingInfo { company number url } }
    lineItems ${edges(`id title variantTitle sku quantity requiresShipping isGiftCard originalUnitPriceSet { ${money} }
      totalDiscountSet { ${money} } discountAllocations { allocatedAmountSet { ${money} } } ${taxes}`)}
    metafields ${edges("id namespace key type value")}` },
  { kind: "discountNodes", fields: `id discount { __typename ${discountFragments} }` },
  { kind: "giftCards", fields: "id lastCharacters enabled expiresOn note initialValue { amount currencyCode } balance { amount currencyCode }" },
  { kind: "pages", fields: "id handle title body isPublished" },
  { kind: "blogs", fields: "id handle title" },
  { kind: "articles", fields: `id handle title blog { id handle } author { name } body summary isPublished publishedAt tags image { ${image} }` },
  { kind: "menus", fields: `id handle title isDefault createdAt items { ${menuItem} items { ${menuItem} items { ${menuItem} } } }` },
  { kind: "urlRedirects", fields: "id path target" },
  { kind: "inventoryItems", fields: `id sku variants ${edges("id sku selectedOptions { name value } product { handle }")}
    inventoryLevels(includeInactive: true) ${edges('id location { id name isActive } quantities(names: ["on_hand"]) { name quantity }')}` },
  { kind: "metaobjectDefinitions", fields: "id type name description displayNameKey access { storefront } fieldDefinitions { key name description required type { name } }" },
  { kind: "sellingPlanGroups", fields: planGroupFields },
] as const;

type Connection<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } };
const paged = (field: string, fields: string) => `${field}(first: 100, after: $cursor) { nodes { ${fields} } pageInfo { hasNextPage endCursor } }`;

async function paginate<T>(
  source: ShopifySource, document: string, id: string, select: (payload: unknown) => Connection<T> | null | undefined,
): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const payload: unknown = await source.query<unknown>(document, { id, cursor });
    const page = select(payload);
    if (!page || !Array.isArray(page.nodes)) throw new ShopifyReadError("Shopify omitted required history data");
    rows.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) return rows;
    const next = page.pageInfo.endCursor;
    if (!next || next === cursor) throw new ShopifyReadError("Shopify Admin pagination did not advance");
    cursor = next;
  }
}

// Shopify bulk queries reject connections inside list fields such as Order.fulfillments.
async function readFulfillmentLineItems(source: ShopifySource, bulk: string, children: string[]): Promise<void> {
  type Item = { id: string; quantity: number; lineItem: { id: string } };
  const fields = paged("fulfillmentLineItems", "id quantity lineItem { id }");
  const document = `query FulfillmentItems($id: ID!, $cursor: String) { fulfillment(id: $id) { ${fields} } }`;
  for (const line of bulk.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let order: { id?: unknown; __parentId?: unknown; fulfillments?: { id?: unknown }[] } | null;
    try { order = JSON.parse(line); } catch { continue; }
    if (typeof order?.id !== "string" || parseGid(order.id)?.type !== "Order" || order.__parentId || !Array.isArray(order.fulfillments)) continue;
    for (const fulfillment of order.fulfillments) {
      if (typeof fulfillment?.id !== "string" || parseGid(fulfillment.id)?.type !== "Fulfillment") continue;
      const id = inboundGid(fulfillment.id);
      const items = await paginate<Item>(source, document, id,
        (p) => (p as { fulfillment?: { fulfillmentLineItems: Connection<Item> } }).fulfillment?.fulfillmentLineItems);
      for (const item of items) children.push(JSON.stringify({ ...item, __parentId: id }));
    }
  }
}

async function readOrderDetails(source: ShopifySource, drafts: Drafts): Promise<void> {
  type Shipping = { title: string; originalPriceSet: MoneyBag; discountedPriceSet: MoneyBag; taxLines: { title: string; rate: number; priceSet: MoneyBag }[] };
  type MoneyBag = { shopMoney: { amount: string } };
  type Discount = {
    __typename: string; code?: string; title?: string; targetType: string; allocationMethod: string;
    value: { __typename: string; amount?: string; percentage?: number };
  };
  // https://shopify.dev/docs/api/admin-graphql/latest/interfaces/DiscountApplication
  const discountApplications = paged("discountApplications", `__typename targetType allocationMethod
    ... on DiscountCodeApplication { code } ... on AutomaticDiscountApplication { title }
    ... on ManualDiscountApplication { title } ... on ScriptDiscountApplication { title }
    value { __typename ... on MoneyV2 { amount } ... on PricingPercentageValue { percentage } }`);
  const shippingLines = paged("shippingLines", shipment);
  // A refund's line items and shipping lines are connections, and the orders bulk query has no connection left to read them: one read per refund.
  const refundLines = paged("refundLineItems", `lineItem { id } quantity restockType subtotalSet { ${money} } totalTaxSet { ${money} }`);
  const refundShipping = paged("refundShippingLines", `subtotalAmountSet { ${money} } taxAmountSet { ${money} }`);
  type RefundSelect = { refund?: Record<string, Connection<unknown>> };
  for (const order of drafts.orders) {
    const id = `gid://shopify/Order/${order.body.sourceIdentifier}`;
    const currency = String(order.body.currency);
    if (order.body.shippingTitle || order.body.shippingMinor) {
      const rows = await paginate<Shipping>(source, `query Shipping($id: ID!, $cursor: String) { order(id: $id) { ${shippingLines} } }`, id,
        (p) => (p as { order?: { shippingLines: Connection<Shipping> } }).order?.shippingLines);
      order.body.shippingLines = rows.map((line) => ({
        title: line.title, priceMinor: parseMinor(line.originalPriceSet.shopMoney.amount, currency),
        discountedPriceMinor: parseMinor(line.discountedPriceSet.shopMoney.amount, currency), taxLines: line.taxLines.map((tax) => ({
          title: tax.title, rate: tax.rate, amountMinor: parseMinor(tax.priceSet.shopMoney.amount, currency),
        })),
      }));
    }
    const refunds = (order.body.refunds ?? []) as { sourceId: string }[];
    if (refunds.length) {
      const indexOfLine = new Map<unknown, number>((order.body.lineItems as { sourceId?: string }[]).map((line, i) => [`gid://shopify/LineItem/${line.sourceId}`, i]));
      const m = (set: { shopMoney?: { amount?: string } } | null | undefined, fallback?: string) => {
        const amount = set?.shopMoney?.amount ?? fallback;
        return amount === undefined ? undefined : parseMinor(amount, currency);
      };
      for (const refund of refunds) {
        const refundId = `gid://shopify/Refund/${refund.sourceId}`;
        const nodes = (field: string, document: string) => paginate<unknown>(source, document, refundId, (p) => (p as RefundSelect).refund?.[field]);
        const detail = refundDetail({
          refundLineItems: await nodes("refundLineItems", `query RefundLines($id: ID!, $cursor: String) { refund(id: $id) { ${refundLines} } }`),
          refundShippingLines: await nodes("refundShippingLines", `query RefundShipping($id: ID!, $cursor: String) { refund(id: $id) { ${refundShipping} } }`),
        }, () => [], indexOfLine, m);
        Object.assign(refund, detail);
      }
    }
    if (order.body.discountMinor || (order.body.discountCodes as string[] | undefined)?.length) {
      const rows = await paginate<Discount>(source, `query Discounts($id: ID!, $cursor: String) { order(id: $id) { ${discountApplications} } }`, id,
        (p) => (p as { order?: { discountApplications: Connection<Discount> } }).order?.discountApplications);
      order.body.discountApplications = rows.map((item) => ({
        type: item.__typename, title: item.title ?? item.code ?? "", targetType: item.targetType, allocationMethod: item.allocationMethod,
        valueType: item.value.__typename, value: String(item.value.amount ?? item.value.percentage ?? ""),
      }));
    }
  }
}

type DiscountItems = { __typename: string; products?: { nodes: unknown[] }; productVariants?: { nodes: unknown[] }; collections?: { nodes: unknown[] } };
type GraphDiscount = {
  id: string; discount: {
    __typename: string; title?: string; customerGets?: { items?: DiscountItems }; customerBuys?: { items?: DiscountItems };
    codes?: { nodes: { id: string; code: string }[] };
  };
};
async function readDiscountDetails(source: ShopifySource, bulk: string, currency: string, drafts: Drafts): Promise<void> {
  for (const line of bulk.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let node: GraphDiscount;
    try { node = JSON.parse(line); } catch {
      readBulkJsonl(line, currency, drafts);
      continue;
    }
    const discount = node?.discount;
    const id = node?.id;
    const type = discountTypes.find(([type]) => discount?.__typename === type)?.[0];
    if (id && type?.startsWith("DiscountCode")) {
      type Code = { id: string; code: string };
      discount.codes = { nodes: await paginate<Code>(source,
        `query Codes($id: ID!, $cursor: String) { discountNode(id: $id) { discount { ... on ${type} { ${paged("codes", "id code")} } } } }`, id,
        (p) => (p as { discountNode?: { discount?: { codes?: Connection<Code> } } }).discountNode?.discount?.codes) };
    }
    if (id && type) for (const side of ["customerGets", "customerBuys"] as const) {
      const items = discount[side]?.items;
      if (!items || (items.__typename !== "DiscountProducts" && items.__typename !== "DiscountCollections")) continue;
      const targetType = items.__typename;
      for (const [field, fields] of targetType === "DiscountProducts" ? [["products", "id handle"], ["productVariants", "id"]] as const : [["collections", "id handle"]] as const) {
        items[field] = { nodes: await paginate(source,
          `query DiscountTargets($id: ID!, $cursor: String) { discountNode(id: $id) { discount { ... on ${type} {
            ${side} { items { ... on ${targetType} { ${paged(field, fields)} } } }
          } } } }`, id,
          (p) => (p as { discountNode?: { discount?: Record<typeof side, { items?: Record<string, Connection<unknown>> }> } }).discountNode?.discount?.[side]?.items?.[field]) };
      }
    }
    readBulkJsonl(JSON.stringify(node), currency, drafts);
  }
}

export async function loadShopifyDrafts(
  source: ShopifySource, currency: string, progress?: (phase: string) => void | Promise<void>,
): Promise<Drafts> {
  const drafts = emptyDrafts();
  await progress?.("shop");
  // https://shopify.dev/docs/api/admin-graphql/latest/queries/currentAppInstallation
  const { shop, currentAppInstallation } = await source.query<{
    shop: { currencyCode: string }; currentAppInstallation: { accessScopes: { handle: string }[] };
  }>("query ImportShopCurrency { shop { currencyCode } currentAppInstallation { accessScopes { handle } } }", {});
  if (shop?.currencyCode !== currency) throw new ShopifyReadError("Shopify and Archway shop currencies must match to import catalog prices");
  if (!currentAppInstallation?.accessScopes.some(({ handle }) => handle === "read_all_orders")) {
    drafts.skips.push({ kind: "order", ref: "orders older than 60 days", reason: "Shopify requires read_all_orders access to read the full order history" });
  }
  const stage = async (kind: string, read: () => Promise<void>) => {
    await progress?.(kind);
    try {
      await read();
    } catch (error) {
      if (error instanceof ShopifyReadError && error.accessDenied) drafts.skips.push({ kind, ref: "Shopify API", reason: error.message });
      else throw error;
    }
  };
  for (const { kind, fields } of bulkReads) await stage(kind, async () => {
    const bulk = await source.bulk(`{ ${kind} ${edges(fields)} }`);
    if (kind === "discountNodes") await readDiscountDetails(source, bulk, currency, drafts);
    else if (kind === "orders" && bulk) {
      const children: string[] = [];
      await stage("fulfillmentLineItems", () => readFulfillmentLineItems(source, bulk, children));
      readBulkJsonl([bulk, ...children].join("\n"), currency, drafts);
    } else readBulkJsonl(bulk, currency, drafts);
  });
  // Shopify's root sellingPlanGroups is app-scoped. Product-selling plan associations expose other installed apps' attached groups.
  // https://shopify.dev/docs/api/admin-graphql/latest/objects/Product#field-Product.fields.sellingPlanGroups
  await stage("attachedSellingPlanGroups", async () => {
    const bulk = await source.bulk(`{ products ${edges(`id sellingPlanGroups ${edges(planGroupFields)}`)} }`);
    readBulkJsonl(bulk, currency, drafts, true);
  });
  if (drafts.orders.length) await stage("orderDetails", () => readOrderDetails(source, drafts));
  const definitions = drafts.extra.filter((draft) => draft.kind === "metaobjectDefinition");
  for (const definition of definitions) await stage("metaobjects", async () => {
    const bulk = await source.bulk(`{ metaobjects(type: ${JSON.stringify(definition.data.type)}) ${edges(metaobjectFields)} }`);
    readBulkJsonl(bulk, currency, drafts);
  });
  drafts.skips.push({ kind: "subscription", ref: "Shopify API", reason: "Stripe Billing subscription migration is a follow-up" });
  preferLocationInventory(drafts);
  return drafts;
}
