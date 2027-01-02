// End-to-end zero-key tour: probes Discovery and /ready, builds a Storefront cart with WELCOME10 and DEMO-GIFT-CARD-2026,
// completes a $0 hosted checkout, and optionally verifies the order via Admin GraphQL when ARCHWAY_OWNER_KEY is set.
// Pass --strict (or TOUR_STRICT=1) in release gates to validate ARCHWAY_OWNER_KEY, GET / (apiVersion=2026-10) and GET /ready
// BEFORE placing any order, and fail closed if the direct order lookup mismatches.
// Pass --refund (or --cleanup) with ARCHWAY_OWNER_KEY to refund the placed demo order back to DEMO-GIFT-CARD-2026 so
// repeated automated runs do not exhaust the seeded gift card.
// Run: node examples/tour.ts   (optional: ARCHWAY_OWNER_KEY='cmk_...' node examples/tour.ts [--strict] [--refund|--cleanup])
// Compatible with Node.js 22.18+, 24 LTS, and 26 (or Node.js 22.6-22.17 with --experimental-strip-types); zero npm dependencies.

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_API_VERSION = "2026-10";
const DEMO_DISCOUNT_CODE = "WELCOME10";
const DEMO_GIFT_CARD_CODE = "DEMO-GIFT-CARD-2026";
const DEMO_BUYER_EMAIL = "demo@example.com";
const MAX_DEMO_VARIANT_PRICE = 85;

type Money = { amount: string; currencyCode: string };
type UserError = { field?: string[] | null; message: string; code?: string | null };
type AppliedGiftCard = { lastCharacters: string; amountUsed: Money; balance: Money };
type Cart = {
  id: string;
  checkoutUrl: string;
  totalQuantity: number;
  cost: { subtotalAmount?: Money; totalAmount: Money };
  discountCodes?: { code: string; applicable: boolean }[];
  appliedGiftCards?: AppliedGiftCard[];
};
type ProductNode = {
  id: string;
  title: string;
  handle: string;
  variants: {
    nodes: { id: string; title: string; availableForSale: boolean; price: Money }[];
  };
};
type Cost = {
  requestedQueryCost?: number;
  actualQueryCost?: number;
  throttleStatus?: {
    maximumAvailable?: number;
    currentlyAvailable?: number;
    restoreRate?: number;
  };
};
type AdminOrder = {
  id: string;
  legacyResourceId?: string | null;
  name: string;
  displayFinancialStatus?: string | null;
  totalPriceSet?: { shopMoney?: Money | null } | null;
  totalShippingPriceSet?: { shopMoney?: Money | null } | null;
  lineItems?: { nodes: { id: string; quantity: number }[] } | null;
};

type DemoAddress = {
  firstName: string;
  lastName: string;
  address1: string;
  city: string;
  province?: string;
  country: string;
  zip: string;
};

function demoAddressFor(countryCode: string): DemoAddress {
  const code = countryCode.trim().toUpperCase() || "CA";
  if (code === "CA") {
    return {
      firstName: "Demo",
      lastName: "Shopper",
      address1: "150 Elgin St",
      city: "Ottawa",
      province: "ON",
      country: "CA",
      zip: "K2P 1L4",
    };
  }
  if (code === "US") {
    return {
      firstName: "Demo",
      lastName: "Shopper",
      address1: "123 Main St",
      city: "San Francisco",
      province: "CA",
      country: "US",
      zip: "94105",
    };
  }
  if (code === "GB") {
    return {
      firstName: "Demo",
      lastName: "Shopper",
      address1: "10 Downing St",
      city: "London",
      country: "GB",
      zip: "SW1A 2AA",
    };
  }
  return {
    firstName: "Demo",
    lastName: "Shopper",
    address1: "123 Demo St",
    city: "Demo City",
    country: code,
    zip: "10001",
  };
}

function fractionDigitsFor(currencyCode: string): number {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currencyCode }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

function formatMoney(money: Money | null | undefined): string {
  if (!money) return "0.00";
  const parsed = Number(money.amount);
  const amount = Number.isFinite(parsed) ? parsed.toFixed(fractionDigitsFor(money.currencyCode)) : money.amount;
  return `${amount} ${money.currencyCode}`;
}

function formatCost(cost?: Cost): string {
  if (!cost) return "no cost reported";
  const parts: string[] = [];
  if (typeof cost.actualQueryCost === "number" && typeof cost.requestedQueryCost === "number") {
    parts.push(`cost ${cost.actualQueryCost}/${cost.requestedQueryCost}`);
  }
  const ts = cost.throttleStatus;
  if (ts && typeof ts.currentlyAvailable === "number" && typeof ts.maximumAvailable === "number") {
    parts.push(`${ts.currentlyAvailable}/${ts.maximumAvailable} left`);
  }
  if (ts && typeof ts.restoreRate === "number") {
    parts.push(`restore ${ts.restoreRate}/s`);
  }
  return parts.length > 0 ? parts.join(", ") : "no cost reported";
}

function checkUserErrors(step: string, errors: UserError[] | undefined): void {
  if (!errors || errors.length === 0) return;
  const detail = errors.map((e) => `${e.field?.join(".") ?? step}: ${e.message}`).join("; ");
  throw new Error(`${step} failed: ${detail}`);
}

function extractOrderNameFromHtml(html: string): string | null {
  const byId = /id="order-number"[^>]*>([^<]+)</i.exec(html);
  if (byId?.[1]?.trim()) return byId[1].trim();
  const byHash = /Order\s+(#\d+)/i.exec(html);
  return byHash?.[1] ?? null;
}

function decodeHtmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const match of tag.matchAll(re)) {
    const name = match[1]!.toLowerCase();
    const raw = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = decodeHtmlAttr(raw);
  }
  return attrs;
}

function parseReviewConfirmForm(html: string, baseUrl: string): { actionUrl: URL; fields: URLSearchParams } {
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  for (const match of html.matchAll(formRe)) {
    const attrs = parseAttributes(match[1] ?? "");
    if ((attrs.method ?? "").toLowerCase() !== "post") continue;
    if (!attrs.action) continue;
    const fields = new URLSearchParams();
    const inputRe = /<input\b([^>]*)>/gi;
    for (const inputMatch of (match[2] ?? "").matchAll(inputRe)) {
      const inputAttrs = parseAttributes(inputMatch[1] ?? "");
      if ((inputAttrs.type ?? "").toLowerCase() !== "hidden") continue;
      if (inputAttrs.name) fields.append(inputAttrs.name, inputAttrs.value ?? "");
    }
    if (!fields.has("confirm_token") && attrs.id !== "zero-due-confirm-form") continue;
    return { actionUrl: new URL(attrs.action, baseUrl), fields };
  }
  throw new Error(
    "Hosted checkout review HTML did not contain a POST confirmation form with a confirm_token field. Ensure the cart totals $0 and review confirmation is enabled.",
  );
}

function pickDemoVariant(products: ProductNode[]) {
  const available = products.flatMap((product) =>
    product.variants.nodes
      .filter((variant) => variant.availableForSale && Number.isFinite(Number(variant.price.amount)))
      .map((variant) => ({ ...variant, product: product.title, numericPrice: Number(variant.price.amount) })),
  );
  if (available.length === 0) return null;
  const positiveAffordable = available
    .filter((v) => v.numericPrice > 0 && v.numericPrice <= MAX_DEMO_VARIANT_PRICE)
    .sort((a, b) => a.numericPrice - b.numericPrice);
  if (positiveAffordable.length > 0) return positiveAffordable[0];
  const anyAffordable = available
    .filter((v) => v.numericPrice <= MAX_DEMO_VARIANT_PRICE)
    .sort((a, b) => a.numericPrice - b.numericPrice);
  if (anyAffordable.length > 0) return anyAffordable[0];
  return available.sort((a, b) => a.numericPrice - b.numericPrice)[0];
}

const CATALOG_QUERY = `query TourCatalog($first: Int!) {
  shop {
    name
    paymentSettings {
      countryCode
      currencyCode
    }
  }
  products(first: $first) {
    nodes {
      id
      title
      handle
      variants(first: 5) {
        nodes {
          id
          title
          availableForSale
          price { amount currencyCode }
        }
      }
    }
  }
}`;

const CART_FIELDS = `
  id
  checkoutUrl
  totalQuantity
  cost {
    subtotalAmount { amount currencyCode }
    totalAmount { amount currencyCode }
  }
  discountCodes { code applicable }
  appliedGiftCards {
    lastCharacters
    amountUsed { amount currencyCode }
    balance { amount currencyCode }
  }
`;

const ADMIN_ORDER_BY_ID_QUERY = `query TourOrderById($id: ID!) {
  order(id: $id) {
    id
    legacyResourceId
    name
    displayFinancialStatus
    totalPriceSet {
      shopMoney { amount currencyCode }
    }
    totalShippingPriceSet {
      shopMoney { amount currencyCode }
    }
    lineItems(first: 20) {
      nodes { id quantity }
    }
  }
}`;

const ADMIN_REFUND_MUTATION = `mutation TourRefund($input: RefundInput!, $key: String!) {
  refundCreate(input: $input) @idempotent(key: $key) {
    refund {
      totalRefundedSet {
        shopMoney { amount currencyCode }
      }
    }
    userErrors { field message }
  }
}`;

const MONEY_SCALE = 1_000_000n;
function toMicros(amount: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(amount.trim());
  if (!m) throw new Error(`Invalid money amount: ${JSON.stringify(amount)}`);
  return BigInt(m[1]!) * MONEY_SCALE + BigInt((m[2] ?? "").padEnd(6, "0"));
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

/** Rewrites only loopback checkout origins (for example host-mapped ports inside Docker) to the reachable loopback API origin. */
export function rewriteLoopbackRequestUrl(target: URL, apiOriginUrl: URL): URL {
  if (
    target.origin !== apiOriginUrl.origin &&
    isLoopbackHost(target.hostname) &&
    isLoopbackHost(apiOriginUrl.hostname)
  ) {
    return new URL(`${target.pathname}${target.search}${target.hash}`, apiOriginUrl.origin);
  }
  return target;
}

async function main(): Promise<void> {
  const { values: cli } = parseArgs({
    args: process.argv.slice(2),
    options: {
      strict: { type: "boolean", default: false },
      refund: { type: "boolean", default: false },
      cleanup: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const strictEnv = process.env.TOUR_STRICT?.trim().toLowerCase();
  const strict = cli.strict || strictEnv === "1" || strictEnv === "true";
  const refundOrder = Boolean(cli.refund || cli.cleanup);

  const apiUrl = (process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
  const apiOriginUrl = new URL(apiUrl);
  const adminUrl = (process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3713").replace(/\/+$/, "");
  const storefrontToken = process.env.ARCHWAY_STOREFRONT_TOKEN ?? "prototype-not-a-secret";
  const rawAdminKey = process.env.ARCHWAY_OWNER_KEY ?? process.env.ARCHWAY_ADMIN_KEY;
  const ownerKey = rawAdminKey && rawAdminKey.startsWith("cmk_") ? rawAdminKey : undefined;
  const log = (line: string) => console.log(line);

  if ((strict || refundOrder) && !ownerKey) {
    throw new Error(
      strict
        ? "Strict mode requires ARCHWAY_OWNER_KEY (cmk_...) before creating a cart or placing an order"
        : "--refund/--cleanup requires ARCHWAY_OWNER_KEY (cmk_...) before creating a cart or placing an order",
    );
  }

  let apiVersion = DEFAULT_API_VERSION;
  let resolvedOrgId: string | undefined;

  async function resolveOwnerOrgId(): Promise<string> {
    if (resolvedOrgId) return resolvedOrgId;
    const meRes = await fetch(`${apiUrl}/admin/v1/me`, {
      headers: {
        authorization: `Bearer ${ownerKey!}`,
        accept: "application/json",
      },
    });
    if (meRes.status !== 200) {
      throw new Error(`GET /admin/v1/me answered HTTP ${meRes.status} (check ARCHWAY_OWNER_KEY)`);
    }
    const me = (await meRes.json().catch(() => null)) as { orgId?: unknown } | null;
    if (typeof me?.orgId !== "string" || !me.orgId.trim()) {
      throw new Error("GET /admin/v1/me did not return an orgId");
    }
    resolvedOrgId = me.orgId.trim();
    return resolvedOrgId;
  }

  async function storefront<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`${apiUrl}/api/${apiVersion}/graphql.json`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-storefront-access-token": storefrontToken,
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[]; error?: string };
    const detail = body.errors?.length ? body.errors.map((e) => e.message).join("; ") : (body.error ?? "no data");
    if (!res.ok || body.errors?.length || !body.data) {
      throw new Error(`Storefront GraphQL answered HTTP ${res.status}: ${detail}`);
    }
    return body.data;
  }

  async function admin<T>(
    query: string,
    variables: Record<string, unknown> = {},
    extraHeaders: Record<string, string> = {},
  ): Promise<{ data: T; extensions?: { cost?: Cost } }> {
    const res = await fetch(`${apiUrl}/admin/api/${apiVersion}/graphql.json`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-access-token": ownerKey!,
        ...extraHeaders,
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      data?: T;
      errors?: string | { message: string }[];
      extensions?: { cost?: Cost };
    };
    const detail = typeof body.errors === "string"
      ? body.errors
      : body.errors?.length
        ? body.errors.map((e) => e.message).join("; ")
        : undefined;
    if (!res.ok || detail || !body.data) {
      throw new Error(`Admin GraphQL answered HTTP ${res.status}: ${detail ?? "no data"}`);
    }
    return { data: body.data, extensions: body.extensions };
  }

  let discoveryRes: Response;
  try {
    discoveryRes = await fetch(`${apiUrl}/`, { headers: { accept: "application/json" } });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not reach Archway Commerce at ${apiUrl} (${reason}). Start the local stack first: ./scripts/quickstart.sh --prebuilt`,
    );
  }

  if (discoveryRes.ok) {
    const discovery = (await discoveryRes.json().catch(() => null)) as { service?: string; apiVersion?: string } | null;
    if (strict && discovery?.apiVersion !== DEFAULT_API_VERSION) {
      throw new Error(`GET / discovery apiVersion=${JSON.stringify(discovery?.apiVersion ?? null)}, expected ${JSON.stringify(DEFAULT_API_VERSION)}`);
    }
    if (discovery?.apiVersion && /^\d{4}-\d{2}$/.test(discovery.apiVersion)) {
      apiVersion = discovery.apiVersion;
    }
    log(`1. Engine        ${discovery?.service ?? "archway-commerce"}  api=${apiVersion}  (${apiUrl})`);
  } else if (discoveryRes.status === 404 && !strict) {
    log(`1. Engine        ${apiUrl}  api=${apiVersion} (discovery endpoint not present on this image tag)`);
  } else {
    throw new Error(`GET / answered HTTP ${discoveryRes.status}`);
  }

  const readyRes = await fetch(`${apiUrl}/ready`, { headers: { accept: "application/json" } });
  if (readyRes.status === 200) {
    const ready = (await readyRes.json().catch(() => null)) as { ok?: boolean } | null;
    if (strict ? ready?.ok !== true : ready?.ok === false) {
      throw new Error("Engine readiness check did not return ok=true. Check: docker compose logs app db");
    }
    log("   Readiness     ok (PostgreSQL 18 + forced tenant RLS)");
  } else if (readyRes.status === 404 && !strict) {
    log("   Readiness     skipped (older image tag without /ready)");
  } else {
    throw new Error(`GET /ready answered HTTP ${readyRes.status}. Check: docker compose logs app db`);
  }

  if (strict || refundOrder) {
    await resolveOwnerOrgId();
  }

  const catalog = await storefront<{
    shop: { name: string; paymentSettings?: { countryCode?: string | null; currencyCode?: string | null } | null };
    products: { nodes: ProductNode[] };
  }>(CATALOG_QUERY, { first: 20 });

  const countryCode = catalog.shop.paymentSettings?.countryCode?.trim().toUpperCase() || "CA";
  const currencyCode = catalog.shop.paymentSettings?.currencyCode?.trim().toUpperCase() || "CAD";
  const variant = pickDemoVariant(catalog.products.nodes);
  if (!variant) {
    throw new Error("No available product variant found. Seed the demo shop first: pnpm seed (or ./scripts/quickstart.sh)");
  }
  log(
    `2. Catalog       ${catalog.shop.name} (${countryCode}/${currencyCode})  picked "${variant.product}" (${variant.title}) at ${formatMoney(variant.price)}`,
  );

  const created = await storefront<{ cartCreate: { cart: Cart | null; userErrors: UserError[] } }>(
    `mutation TourCartCreate { cartCreate(input: {}) { cart { ${CART_FIELDS} } userErrors { field message } } }`,
  );
  checkUserErrors("cartCreate", created.cartCreate.userErrors);
  if (!created.cartCreate.cart) throw new Error("cartCreate returned no cart");
  const cartId = created.cartCreate.cart.id;

  const added = await storefront<{ cartLinesAdd: { cart: Cart | null; userErrors: UserError[] } }>(
    `mutation TourCartLinesAdd($cartId: ID!, $lines: [CartLineInput!]!) {
      cartLinesAdd(cartId: $cartId, lines: $lines) { cart { ${CART_FIELDS} } userErrors { field message } }
    }`,
    { cartId, lines: [{ merchandiseId: variant.id, quantity: 1 }] },
  );
  checkUserErrors("cartLinesAdd", added.cartLinesAdd.userErrors);

  const discounted = await storefront<{ cartDiscountCodesUpdate: { cart: Cart | null; userErrors: UserError[] } }>(
    `mutation TourCartDiscounts($cartId: ID!, $discountCodes: [String!]!) {
      cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $discountCodes) { cart { ${CART_FIELDS} } userErrors { field message } }
    }`,
    { cartId, discountCodes: [DEMO_DISCOUNT_CODE] },
  );
  checkUserErrors("cartDiscountCodesUpdate", discounted.cartDiscountCodesUpdate.userErrors);

  const gifted = await storefront<{ cartGiftCardCodesUpdate: { cart: Cart | null; userErrors: UserError[] } }>(
    `mutation TourCartGiftCards($cartId: ID!, $giftCardCodes: [String!]!) {
      cartGiftCardCodesUpdate(cartId: $cartId, giftCardCodes: $giftCardCodes) { cart { ${CART_FIELDS} } userErrors { field message } }
    }`,
    { cartId, giftCardCodes: [DEMO_GIFT_CARD_CODE] },
  );
  checkUserErrors("cartGiftCardCodesUpdate", gifted.cartGiftCardCodesUpdate.userErrors);

  const identified = await storefront<{ cartBuyerIdentityUpdate: { cart: Cart | null; userErrors: UserError[] } }>(
    `mutation TourCartBuyer($cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!) {
      cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity) { cart { ${CART_FIELDS} } userErrors { field message } }
    }`,
    {
      cartId,
      buyerIdentity: {
        email: DEMO_BUYER_EMAIL,
        countryCode,
        deliveryAddressPreferences: [{ deliveryAddress: demoAddressFor(countryCode) }],
      },
    },
  );
  checkUserErrors("cartBuyerIdentityUpdate", identified.cartBuyerIdentityUpdate.userErrors);
  const cart = identified.cartBuyerIdentityUpdate.cart;
  if (!cart) throw new Error("cartBuyerIdentityUpdate returned no cart");

  const discountEntry = cart.discountCodes?.find((d) => d.code.toUpperCase() === DEMO_DISCOUNT_CODE);
  const discountSummary = discountEntry?.applicable ? `${DEMO_DISCOUNT_CODE} applied` : `${DEMO_DISCOUNT_CODE} skipped`;
  const appliedCard = cart.appliedGiftCards?.[0];
  const cardSummary = appliedCard
    ? `gift card ...${appliedCard.lastCharacters} (-${formatMoney(appliedCard.amountUsed)}, ${formatMoney(appliedCard.balance)} left)`
    : `${DEMO_GIFT_CARD_CODE} has no remaining balance`;
  log(`3. Cart          ${cart.totalQuantity} item, ${discountSummary}, ${cardSummary}`);

  const amountDueMicros = toMicros(cart.cost.totalAmount.amount);
  const cardDepleted = !appliedCard || toMicros(appliedCard.amountUsed.amount) <= 0n;
  const recoveryHint =
    `Pass --refund to restore the gift card balance automatically on repeated runs: ARCHWAY_OWNER_KEY='cmk_...' node examples/tour.ts --refund. `
    + `To restore funding now, issue a gift card in Merchant Admin (${adminUrl}/gift-cards), or reset the demo volume: `
    + `docker compose -f docker-compose.prebuilt.yml down -v && ./scripts/quickstart.sh --prebuilt `
    + `(source build: docker compose down -v && ./scripts/quickstart.sh)`;
  if (cardDepleted && amountDueMicros !== 0n) {
    throw new Error(
      `Checkout cannot complete with $0 due: ${DEMO_GIFT_CARD_CODE} is depleted or not seeded and ${formatMoney(cart.cost.totalAmount)} remains due. ${recoveryHint}`,
    );
  }
  if (amountDueMicros !== 0n) {
    throw new Error(
      `Checkout cannot complete with $0 due: ${formatMoney(cart.cost.totalAmount)} remains due after applying ${DEMO_DISCOUNT_CODE} and ${DEMO_GIFT_CARD_CODE}. ${recoveryHint}`,
    );
  }
  if (strict && cardDepleted) {
    throw new Error(
      `Strict mode requires ${DEMO_GIFT_CARD_CODE} to apply a positive amount (applied ${appliedCard ? formatMoney(appliedCard.amountUsed) : "none"}). ${recoveryHint}`,
    );
  }

  const checkoutUrl = new URL(cart.checkoutUrl);
  const checkoutOrigin = checkoutUrl.origin;
  const reviewRes = await fetch(rewriteLoopbackRequestUrl(checkoutUrl, apiOriginUrl), {
    method: "GET",
    redirect: "manual",
    headers: { accept: "text/html" },
  });

  if (reviewRes.status === 503) {
    throw new Error(
      `Hosted checkout answered HTTP 503 (payment provider not configured for remaining balance). Issue a fresh gift card in Merchant Admin (${adminUrl}/gift-cards) or add test credentials in Settings -> Payments.`,
    );
  }
  if (reviewRes.status === 303 || reviewRes.status === 302) {
    const location = reviewRes.headers.get("location") ?? "(missing Location)";
    throw new Error(
      `Hosted checkout unexpectedly redirected (HTTP ${reviewRes.status} -> ${location}) on GET instead of rendering the HTTP 200 final review page.`,
    );
  }
  if (reviewRes.status !== 200) {
    const body = (await reviewRes.text().catch(() => "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    throw new Error(`Hosted checkout review answered HTTP ${reviewRes.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
  }

  const reviewHtml = await reviewRes.text();
  const { actionUrl, fields } = parseReviewConfirmForm(reviewHtml, cart.checkoutUrl);
  if (actionUrl.origin !== checkoutOrigin) {
    throw new Error(`Refusing to submit review confirmation form to cross-origin URL ${actionUrl.origin} (expected ${checkoutOrigin})`);
  }

  const confirmRes = await fetch(rewriteLoopbackRequestUrl(actionUrl, apiOriginUrl), {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: checkoutOrigin,
      accept: "text/html",
    },
    body: fields.toString(),
  });

  if (confirmRes.status !== 303) {
    const body = (await confirmRes.text().catch(() => "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    throw new Error(`Checkout confirmation POST answered HTTP ${confirmRes.status} (expected 303)${body ? `: ${body.slice(0, 200)}` : ""}`);
  }

  const location = confirmRes.headers.get("location");
  if (!location) {
    throw new Error("Checkout confirmation POST (HTTP 303) had no Location header");
  }
  const target = new URL(location, actionUrl);
  const isFreeOrderThanks =
    target.origin === checkoutOrigin &&
    target.pathname === "/orders/thanks" &&
    Boolean(target.searchParams.get("session_id")?.startsWith("free_"));
  if (!isFreeOrderThanks) {
    throw new Error(`Checkout confirmation redirected to unexpected URL ${target.toString()} (expected ${checkoutOrigin}/orders/thanks?session_id=free_...)`);
  }

  const thanksUrl = target.toString();
  const thanksRes = await fetch(rewriteLoopbackRequestUrl(target, apiOriginUrl), {
    headers: { accept: "text/html" },
  });
  if (!thanksRes.ok) {
    throw new Error(`Order thank-you page answered HTTP ${thanksRes.status}`);
  }
  const thanksHtml = await thanksRes.text();
  const orderName = extractOrderNameFromHtml(thanksHtml);
  if (!orderName) {
    throw new Error("Order thank-you page HTML did not contain a concrete order number");
  }

  log(`4. Checkout      $0 order placed (${orderName}) via review + POST confirm (HTTP 303)`);
  log(`   Thank-you URL ${thanksUrl}`);

  if (!ownerKey) {
    log("5. Admin API     skipped (export ARCHWAY_OWNER_KEY to verify via Admin GraphQL)");
    log("   Next:         ARCHWAY_OWNER_KEY='cmk_...' node examples/tour.ts");
    return;
  }

  const orgId = await resolveOwnerOrgId();
  const orderNumber = orderName.replace(/^#/, "");
  const restOrderRes = await fetch(`${apiUrl}/admin/v1/orgs/${encodeURIComponent(orgId)}/orders/${encodeURIComponent(orderNumber)}`, {
    headers: {
      authorization: `Bearer ${ownerKey}`,
      accept: "application/json",
    },
  });
  if (restOrderRes.status !== 200) {
    throw new Error(`Direct Admin lookup for order ${orderName} answered HTTP ${restOrderRes.status}`);
  }
  const restOrderBody = (await restOrderRes.json().catch(() => null)) as {
    order?: { id?: string; legacyId?: string; name?: string };
  } | null;
  const restOrder = restOrderBody?.order;
  if (!restOrder || restOrder.name !== orderName) {
    throw new Error(`Direct Admin lookup did not return order ${orderName} (returned: ${restOrder?.name ?? "none"})`);
  }
  const rawOrderId = restOrder.legacyId ?? restOrder.id;
  if (!rawOrderId) {
    throw new Error(`Direct Admin lookup for order ${orderName} returned no order id`);
  }
  const orderGid = rawOrderId.startsWith("gid://") ? rawOrderId : `gid://shopify/Order/${rawOrderId}`;

  const adminRes = await admin<{ order: AdminOrder | null }>(ADMIN_ORDER_BY_ID_QUERY, { id: orderGid });
  const matched = adminRes.data.order;
  if (!matched || matched.name !== orderName) {
    throw new Error(`Admin GraphQL did not return order ${orderName} (returned: ${matched?.name ?? "none"})`);
  }
  if (matched.displayFinancialStatus !== "PAID") {
    throw new Error(
      `Admin order ${matched.name} has displayFinancialStatus=${JSON.stringify(matched.displayFinancialStatus ?? null)} (expected "PAID")`,
    );
  }
  const orderRef = matched.name.replace(/^#/, "") || matched.legacyResourceId || matched.id.split("/").pop() || "";
  const adminOrderUrl = `${adminUrl}/orders/${encodeURIComponent(orderRef)}`;
  const totalText = formatMoney(matched.totalPriceSet?.shopMoney);
  log(`5. Admin API     Order ${matched.name}  ${totalText}  ${matched.displayFinancialStatus}  (${formatCost(adminRes.extensions?.cost)})`);
  log(`   Merchant UI   ${adminOrderUrl}`);

  if (refundOrder) {
    const orderTotal = matched.totalPriceSet?.shopMoney;
    if (!orderTotal) throw new Error(`Order ${matched.name} lacks totalPriceSet.shopMoney for cleanup refund`);
    const lines = matched.lineItems?.nodes ?? [];
    if (lines.length === 0) throw new Error(`Order ${matched.name} has no line items to refund`);
    const shippingMicros = matched.totalShippingPriceSet?.shopMoney ? toMicros(matched.totalShippingPriceSet.shopMoney.amount) : 0n;
    const key = randomUUID();
    const refundRes = await admin<{
      refundCreate: {
        refund: { totalRefundedSet: { shopMoney: Money } } | null;
        userErrors: UserError[];
      };
    }>(
      ADMIN_REFUND_MUTATION,
      {
        input: {
          orderId: matched.id,
          refundLineItems: lines.map((line) => ({ lineItemId: line.id, quantity: line.quantity })),
          ...(shippingMicros > 0n ? { shipping: { fullRefund: true } } : {}),
        },
        key,
      },
      { "idempotency-key": key },
    );
    checkUserErrors("refundCreate", refundRes.data.refundCreate.userErrors);
    const refunded = refundRes.data.refundCreate.refund?.totalRefundedSet.shopMoney;
    if (!refunded) throw new Error("refundCreate returned no refund total");
    if (refunded.currencyCode.trim().toUpperCase() !== orderTotal.currencyCode.trim().toUpperCase()
      || toMicros(refunded.amount) !== toMicros(orderTotal.amount)) {
      throw new Error(
        `Cleanup refund returned ${formatMoney(refunded)}, expected ${formatMoney(orderTotal)}`,
      );
    }
    const afterRes = await admin<{ order: AdminOrder | null }>(ADMIN_ORDER_BY_ID_QUERY, { id: matched.id });
    const afterOrder = afterRes.data.order;
    if (!afterOrder || afterOrder.displayFinancialStatus !== "REFUNDED") {
      throw new Error(
        `Cleanup refund for order ${matched.name} left displayFinancialStatus=${JSON.stringify(afterOrder?.displayFinancialStatus ?? null)} (expected "REFUNDED")`,
      );
    }
    log(`6. Cleanup       Refunded ${formatMoney(refunded)} back to gift card ...${appliedCard?.lastCharacters ?? "2026"} (order ${matched.name} REFUNDED)`);
  } else if (appliedCard && Number(appliedCard.balance.amount) < variant.numericPrice) {
    log(`   Tip:          ${DEMO_GIFT_CARD_CODE} has ${formatMoney(appliedCard.balance)} left; run ARCHWAY_OWNER_KEY='cmk_...' node examples/tour.ts --refund to preserve balance.`);
  }
}

function isDirectEntry(): boolean {
  const meta = import.meta as ImportMeta & { main?: boolean };
  if (typeof meta.main === "boolean") return meta.main;
  const url = import.meta.url;
  if (!url || !url.startsWith("file:") || url.endsWith("/[stdin]") || url.endsWith("/[eval1]")) {
    return true;
  }
  const entry = process.argv[1];
  if (!entry) return true;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(url));
  } catch {
    return resolve(entry) === fileURLToPath(url);
  }
}

if (isDirectEntry()) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
