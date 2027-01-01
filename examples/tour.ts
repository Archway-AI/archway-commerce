// End-to-end zero-key tour: probes Discovery and /ready, builds a Storefront cart with WELCOME10 and DEMO-GIFT-CARD-2026,
// completes a $0 hosted checkout, and optionally verifies the order via Admin GraphQL when ARCHWAY_OWNER_KEY is set.
// Pass --strict (or TOUR_STRICT=1) in release gates to fail closed if /ready is not HTTP 200 ok, $0 checkout is skipped
// or returns no order number, or Admin GraphQL does not return that newly created order with an ID, matching total, and currency.
// Run: node examples/tour.ts   (optional: ARCHWAY_OWNER_KEY=<cmk_...> node examples/tour.ts [--strict])

import { parseArgs } from "node:util";

const DEFAULT_API_VERSION = "2026-10";
const DEMO_DISCOUNT_CODE = "WELCOME10";
const DEMO_GIFT_CARD_CODE = "DEMO-GIFT-CARD-2026";
const DEMO_BUYER_EMAIL = "demo@example.com";
const MAX_DEMO_VARIANT_PRICE = 85;

type Money = { amount: string; currencyCode: string };
type MoneyBag = { shopMoney?: Money | null } | null;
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
  id?: string | null;
  legacyResourceId?: string | null;
  name: string;
  displayFinancialStatus?: string | null;
  subtotalPriceSet?: MoneyBag;
  totalShippingPriceSet?: MoneyBag;
  totalTaxSet?: MoneyBag;
  totalPriceSet?: MoneyBag;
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

function parseMinorUnits(amount: string | null | undefined, digits: number): bigint | null {
  if (typeof amount !== "string") return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!match) return null;
  const [, sign, whole, frac = ""] = match;
  if (frac.length > digits && /[1-9]/.test(frac.slice(digits))) return null;
  const scaled = BigInt(whole + frac.slice(0, digits).padEnd(digits, "0"));
  return sign === "-" ? -scaled : scaled;
}

function formatMinorUnits(minor: bigint, digits: number): string {
  const neg = minor < 0n;
  const abs = (neg ? -minor : minor).toString().padStart(digits + 1, "0");
  if (digits === 0) return `${neg ? "-" : ""}${abs}`;
  return `${neg ? "-" : ""}${abs.slice(0, -digits)}.${abs.slice(-digits)}`;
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

function assertStrictAdminOrder(params: {
  matched: AdminOrder;
  orderName: string;
  preCheckoutOrderIds: ReadonlySet<string>;
  preCheckoutOrderNames: ReadonlySet<string>;
  cart: Cart;
  expectedCurrency: string;
}): void {
  const { matched, orderName, preCheckoutOrderIds, preCheckoutOrderNames, cart, expectedCurrency } = params;

  const orderId = typeof matched.id === "string" ? matched.id.trim() : "";
  if (!orderId) {
    throw new Error(`Strict mode requires a non-empty Admin GraphQL order ID for ${orderName}`);
  }

  if (preCheckoutOrderIds.has(orderId) || preCheckoutOrderNames.has(matched.name)) {
    throw new Error(
      `Strict mode requires a newly created order, but ${matched.name} (${orderId}) already existed in Admin GraphQL before checkout`,
    );
  }

  const financialStatus = matched.displayFinancialStatus?.trim().toUpperCase() ?? "";
  if (financialStatus !== "PAID") {
    throw new Error(
      `Strict mode expected Admin GraphQL order ${matched.name} financial status PAID, got ${financialStatus || "missing"}`,
    );
  }

  const cartCurrency = cart.cost.totalAmount.currencyCode.trim().toUpperCase();
  if (cartCurrency !== expectedCurrency) {
    throw new Error(`Strict mode expected cart currency ${expectedCurrency}, got ${cartCurrency || "missing"}`);
  }

  const totalMoney = matched.totalPriceSet?.shopMoney;
  const totalCurrency = totalMoney?.currencyCode?.trim().toUpperCase() ?? "";
  if (!totalMoney || !totalCurrency) {
    throw new Error(`Strict mode requires totalPriceSet.shopMoney on Admin GraphQL order ${matched.name}`);
  }
  if (totalCurrency !== expectedCurrency) {
    throw new Error(
      `Strict mode expected Admin GraphQL order ${matched.name} currency ${expectedCurrency}, got ${totalCurrency}`,
    );
  }

  for (const [label, bag] of [
    ["subtotalPriceSet", matched.subtotalPriceSet],
    ["totalShippingPriceSet", matched.totalShippingPriceSet],
    ["totalTaxSet", matched.totalTaxSet],
  ] as const) {
    const bagCurrency = bag?.shopMoney?.currencyCode?.trim().toUpperCase();
    if (bagCurrency && bagCurrency !== expectedCurrency) {
      throw new Error(
        `Strict mode expected Admin GraphQL order ${matched.name} ${label} currency ${expectedCurrency}, got ${bagCurrency}`,
      );
    }
  }

  const digits = fractionDigitsFor(expectedCurrency);
  const orderTotalMinor = parseMinorUnits(totalMoney.amount, digits);
  if (orderTotalMinor === null || orderTotalMinor < 0n) {
    throw new Error(
      `Strict mode received invalid totalPriceSet.shopMoney.amount (${totalMoney.amount}) for order ${matched.name}`,
    );
  }

  const cartDueMinor = parseMinorUnits(cart.cost.totalAmount.amount, digits);
  if (cartDueMinor !== 0n) {
    throw new Error(
      `Strict mode requires $0.00 cart balance due after gift card, got ${formatMoney(cart.cost.totalAmount)}`,
    );
  }

  let cartGiftCardMinor = 0n;
  for (const gc of cart.appliedGiftCards ?? []) {
    const gcCurrency = gc.amountUsed.currencyCode.trim().toUpperCase();
    if (gcCurrency !== expectedCurrency) {
      throw new Error(`Strict mode expected applied gift card currency ${expectedCurrency}, got ${gcCurrency}`);
    }
    const usedMinor = parseMinorUnits(gc.amountUsed.amount, digits);
    if (usedMinor === null || usedMinor < 0n) {
      throw new Error(`Strict mode received invalid gift card amountUsed (${gc.amountUsed.amount})`);
    }
    cartGiftCardMinor += usedMinor;
  }

  const subtotalMoney = matched.subtotalPriceSet?.shopMoney;
  const shippingMoney = matched.totalShippingPriceSet?.shopMoney;
  const taxMoney = matched.totalTaxSet?.shopMoney;
  const orderSubtotalMinor = subtotalMoney ? parseMinorUnits(subtotalMoney.amount, digits) : null;
  const orderShippingMinor = shippingMoney ? parseMinorUnits(shippingMoney.amount, digits) : null;
  const orderTaxMinor = taxMoney ? parseMinorUnits(taxMoney.amount, digits) : null;

  if (subtotalMoney && (orderSubtotalMinor === null || orderSubtotalMinor < 0n)) {
    throw new Error(
      `Strict mode received invalid subtotalPriceSet.shopMoney.amount (${subtotalMoney.amount}) for order ${matched.name}`,
    );
  }
  if (shippingMoney && (orderShippingMinor === null || orderShippingMinor < 0n)) {
    throw new Error(
      `Strict mode received invalid totalShippingPriceSet.shopMoney.amount (${shippingMoney.amount}) for order ${matched.name}`,
    );
  }
  if (taxMoney && (orderTaxMinor === null || orderTaxMinor < 0n)) {
    throw new Error(
      `Strict mode received invalid totalTaxSet.shopMoney.amount (${taxMoney.amount}) for order ${matched.name}`,
    );
  }

  const extraChargesMinor = (orderShippingMinor ?? 0n) + (orderTaxMinor ?? 0n);
  if (orderSubtotalMinor !== null) {
    const breakdownTotal = orderSubtotalMinor + extraChargesMinor;
    if (orderTotalMinor !== breakdownTotal) {
      throw new Error(
        `Strict mode expected Admin GraphQL order ${matched.name} total ${formatMinorUnits(breakdownTotal, digits)} ${expectedCurrency} (subtotal + shipping + tax), got ${formatMoney(totalMoney)}`,
      );
    }
  }

  const expectedWithCharges = cartGiftCardMinor + extraChargesMinor;
  const matchesPreShippingCart =
    orderSubtotalMinor !== null && orderSubtotalMinor === cartGiftCardMinor && orderTotalMinor === expectedWithCharges;
  const matchesFullCart = orderTotalMinor === cartGiftCardMinor;

  if (!matchesPreShippingCart && !matchesFullCart) {
    const cartSubtotalMinor = cart.cost.subtotalAmount
      ? parseMinorUnits(cart.cost.subtotalAmount.amount, digits)
      : null;
    const expectedText =
      extraChargesMinor > 0n &&
      expectedWithCharges !== cartGiftCardMinor &&
      (cartSubtotalMinor === null || cartGiftCardMinor <= cartSubtotalMinor)
        ? `${formatMinorUnits(expectedWithCharges, digits)} ${expectedCurrency}`
        : `${formatMinorUnits(cartGiftCardMinor, digits)} ${expectedCurrency}`;
    throw new Error(
      `Strict mode expected Admin GraphQL order ${matched.name} total ${expectedText}, got ${formatMoney(totalMoney)}`,
    );
  }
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

const ADMIN_PRECHECKOUT_ORDERS_QUERY = `query TourPreCheckoutOrders {
  orders(first: 20, reverse: true, sortKey: CREATED_AT) {
    nodes {
      id
      name
    }
  }
}`;

const ADMIN_ORDERS_QUERY = `query TourRecentOrders {
  orders(first: 5, reverse: true, sortKey: CREATED_AT) {
    nodes {
      id
      legacyResourceId
      name
      displayFinancialStatus
      subtotalPriceSet {
        shopMoney { amount currencyCode }
      }
      totalShippingPriceSet {
        shopMoney { amount currencyCode }
      }
      totalTaxSet {
        shopMoney { amount currencyCode }
      }
      totalPriceSet {
        shopMoney { amount currencyCode }
      }
    }
  }
}`;

async function main(): Promise<void> {
  const { values: cli } = parseArgs({
    args: process.argv.slice(2),
    options: { strict: { type: "boolean", default: false } },
    strict: true,
    allowPositionals: false,
  });
  const strictEnv = process.env.TOUR_STRICT?.trim().toLowerCase();
  const strict = cli.strict || strictEnv === "1" || strictEnv === "true";

  const apiUrl = (process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
  const adminUrl = (process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3713").replace(/\/+$/, "");
  const storefrontToken = process.env.ARCHWAY_STOREFRONT_TOKEN ?? "prototype-not-a-secret";
  const rawAdminKey = process.env.ARCHWAY_OWNER_KEY ?? process.env.ARCHWAY_ADMIN_KEY;
  const ownerKey = rawAdminKey && rawAdminKey.startsWith("cmk_") ? rawAdminKey : undefined;
  const log = (line: string) => console.log(line);

  let apiVersion = DEFAULT_API_VERSION;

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

  async function admin<T>(query: string): Promise<{ data: T; extensions?: { cost?: Cost } }> {
    const res = await fetch(`${apiUrl}/admin/api/${apiVersion}/graphql.json`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-access-token": ownerKey!,
      },
      body: JSON.stringify({ query }),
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
    if (discovery?.apiVersion && /^\d{4}-\d{2}$/.test(discovery.apiVersion)) {
      apiVersion = discovery.apiVersion;
    }
    log(`1. Engine        ${discovery?.service ?? "archway-commerce"}  api=${apiVersion}  (${apiUrl})`);
  } else if (discoveryRes.status === 404) {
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
  const expectedCurrency = (variant.price.currencyCode || currencyCode).trim().toUpperCase();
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

  const printDepletedFallback = (reason: string) => {
    log(`4. Checkout      skipped (${reason})`);
    log(`   Next:         Issue a fresh gift card in Merchant Admin (${adminUrl}/gift-cards),`);
    log(`                 add Stripe/PayPal/Braintree test keys in Settings -> Payments,`);
    log("                 or reset the local demo volume: docker compose down -v && ./scripts/quickstart.sh");
    if (!ownerKey) {
      log("5. Admin API     skipped (set ARCHWAY_OWNER_KEY to verify orders via Admin GraphQL)");
      log("   Next:         ARCHWAY_OWNER_KEY=<cmk_...> node examples/tour.ts");
    }
  };

  const printPaymentProviderConfigured = (status: number) => {
    const label = status === 200 ? "hosted payment page rendered" : "hosted payment redirect";
    log(`4. Checkout      ${label} (HTTP ${status}; payment provider is configured on this server)`);
    log(`   Checkout URL  ${cart.checkoutUrl}`);
    if (!ownerKey) {
      log("5. Admin API     skipped (set ARCHWAY_OWNER_KEY to verify orders via Admin GraphQL)");
      log("   Next:         ARCHWAY_OWNER_KEY=<cmk_...> node examples/tour.ts");
    }
  };

  const amountDue = Number(cart.cost.totalAmount.amount);
  const cardDepleted = !appliedCard || Number(appliedCard.amountUsed.amount) <= 0;
  if (cardDepleted && amountDue > 0) {
    const reason = `${DEMO_GIFT_CARD_CODE} balance is depleted or not seeded; ${formatMoney(cart.cost.totalAmount)} remains due`;
    if (strict) {
      throw new Error(`Strict mode requires $0 checkout completion, but checkout was skipped: ${reason}`);
    }
    printDepletedFallback(reason);
    return;
  }

  const preCheckoutOrderIds = new Set<string>();
  const preCheckoutOrderNames = new Set<string>();
  if (strict) {
    if (!ownerKey) {
      throw new Error("Strict mode requires ARCHWAY_OWNER_KEY (cmk_...) to verify the placed order via Admin GraphQL");
    }
    const beforeRes = await admin<{ orders: { nodes: Pick<AdminOrder, "id" | "name">[] } }>(ADMIN_PRECHECKOUT_ORDERS_QUERY);
    for (const existing of beforeRes.data.orders.nodes) {
      const existingId = typeof existing.id === "string" ? existing.id.trim() : "";
      const existingName = typeof existing.name === "string" ? existing.name.trim() : "";
      if (existingId) preCheckoutOrderIds.add(existingId);
      if (existingName) preCheckoutOrderNames.add(existingName);
    }
  }

  const checkoutRes = await fetch(cart.checkoutUrl, {
    method: "GET",
    redirect: "manual",
    headers: { accept: "text/html" },
  });

  if (checkoutRes.status === 503) {
    const partialBalance = appliedCard && amountDue > 0;
    const reason = partialBalance
      ? `${DEMO_GIFT_CARD_CODE} only covered ${formatMoney(appliedCard.amountUsed)} and ${formatMoney(cart.cost.totalAmount)} remains due without a payment provider`
      : "this server has no payment provider configured for the remaining cart total";
    if (strict) {
      throw new Error(`Strict mode requires $0 checkout completion, but hosted checkout answered HTTP 503 (${reason})`);
    }
    printDepletedFallback(reason);
    return;
  }

  let thanksUrl: string | null = null;
  let orderName: string | null = null;

  if (checkoutRes.status === 303 || checkoutRes.status === 302) {
    const location = checkoutRes.headers.get("location");
    if (!location) throw new Error(`Checkout redirect (HTTP ${checkoutRes.status}) had no Location header`);
    const target = new URL(location, cart.checkoutUrl);
    const isFreeOrderThanks =
      target.origin === new URL(cart.checkoutUrl).origin &&
      target.pathname === "/orders/thanks" &&
      Boolean(target.searchParams.get("session_id")?.startsWith("free_"));
    if (!isFreeOrderThanks) {
      if (strict) {
        throw new Error(`Strict mode requires $0 checkout redirect to /orders/thanks?session_id=free_..., got HTTP ${checkoutRes.status} redirect elsewhere`);
      }
      printPaymentProviderConfigured(checkoutRes.status);
      return;
    }
    thanksUrl = target.toString();
    const thanksRes = await fetch(thanksUrl, { headers: { accept: "text/html" } });
    if (!thanksRes.ok) {
      throw new Error(`Order thank-you page answered HTTP ${thanksRes.status}`);
    }
    const thanksHtml = await thanksRes.text();
    orderName = extractOrderNameFromHtml(thanksHtml);

    if (!orderName) {
      const sessionId = target.searchParams.get("session_id");
      if (sessionId) {
        const statusRes = await fetch(`${apiUrl}/orders/status?session_id=${encodeURIComponent(sessionId)}`, {
          headers: { accept: "application/json" },
        });
        if (statusRes.ok) {
          const statusBody = (await statusRes.json().catch(() => null)) as { orderNumber?: number } | null;
          if (typeof statusBody?.orderNumber === "number") orderName = `#${statusBody.orderNumber}`;
        }
      }
    }

    if (strict && !orderName) {
      throw new Error("Strict mode requires an order number from /orders/thanks or /orders/status, but none was returned");
    }

    log(`4. Checkout      $0 order placed${orderName ? ` (${orderName})` : ""} via hosted checkout (HTTP ${checkoutRes.status})`);
    log(`   Thank-you URL ${thanksUrl}`);
  } else if (checkoutRes.ok) {
    if (strict) {
      throw new Error(`Strict mode requires $0 checkout completion, but hosted checkout rendered HTTP ${checkoutRes.status} instead of redirecting to /orders/thanks`);
    }
    printPaymentProviderConfigured(checkoutRes.status);
    return;
  } else {
    const body = (await checkoutRes.text().catch(() => "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    throw new Error(`Hosted checkout answered HTTP ${checkoutRes.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
  }

  if (!ownerKey) {
    log("5. Admin API     skipped (export ARCHWAY_OWNER_KEY to verify via Admin GraphQL)");
    log("   Next:         ARCHWAY_OWNER_KEY=<cmk_...> node examples/tour.ts");
    return;
  }

  const adminRes = await admin<{ orders: { nodes: AdminOrder[] } }>(ADMIN_ORDERS_QUERY);
  const nodes = adminRes.data.orders.nodes;
  const matched = strict
    ? nodes.find((o) => o.name === orderName)
    : (orderName ? nodes.find((o) => o.name === orderName) : undefined) ?? nodes[0];
  if (!matched) {
    if (strict) {
      const seen = nodes.map((o) => o.name).join(", ") || "none";
      throw new Error(`Admin GraphQL did not return order ${orderName} (returned: ${seen})`);
    }
    throw new Error("Admin GraphQL returned no orders after checkout completion");
  }
  if (strict) {
    assertStrictAdminOrder({
      matched,
      orderName: orderName!,
      preCheckoutOrderIds,
      preCheckoutOrderNames,
      cart,
      expectedCurrency,
    });
  }
  const resolvedName = matched.name || orderName || "#order";
  const resolvedId = typeof matched.id === "string" ? matched.id.trim() : "";
  const orderRef = matched.name.replace(/^#/, "") || matched.legacyResourceId || resolvedId.split("/").pop() || "";
  const adminOrderUrl = `${adminUrl}/orders/${encodeURIComponent(orderRef)}`;
  const totalText = formatMoney(matched.totalPriceSet?.shopMoney);
  const statusText = matched.displayFinancialStatus ?? "PAID";
  log(`5. Admin API     Order ${resolvedName}  ${totalText}  ${statusText}  (${formatCost(adminRes.extensions?.cost)})`);
  if (resolvedId) {
    log(`   Order ID      ${resolvedId}`);
  }
  log(`   Merchant UI   ${adminOrderUrl}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
