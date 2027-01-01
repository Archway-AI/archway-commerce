// 5-second zero-key end-to-end tour of Archway Commerce.
// Uses only Node 26 built-ins (no pnpm install, no build step, no payment keys required):
//   1. Probes GET / (Discovery) and GET /ready (PostgreSQL 18 + forced tenant RLS)
//   2. Queries Storefront GraphQL 2026-10 catalog and picks an affordable variant (<= 85.00)
//   3. Runs cartCreate -> cartLinesAdd -> cartDiscountCodesUpdate(WELCOME10) ->
//      cartGiftCardCodesUpdate(DEMO-GIFT-CARD-2026) -> cartBuyerIdentityUpdate
//   4. Follows checkoutUrl to complete a $0 order and verifies /orders/thanks
//   5. If ARCHWAY_OWNER_KEY (or ARCHWAY_ADMIN_KEY) starts with cmk_, verifies the order via
//      Admin GraphQL and prints extensions.cost plus the clickable Merchant Admin order link
//
// Run: node examples/tour.ts
// With Admin verification: ARCHWAY_OWNER_KEY=<cmk_...> node examples/tour.ts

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

function formatMoney(money: Money | null | undefined): string {
  if (!money) return "0.00";
  const parsed = Number(money.amount);
  const amount = Number.isFinite(parsed) ? parsed.toFixed(2) : money.amount;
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

const ADMIN_ORDERS_QUERY = `query TourRecentOrders {
  orders(first: 5, reverse: true, sortKey: CREATED_AT) {
    nodes {
      id
      legacyResourceId
      name
      displayFinancialStatus
      totalPriceSet {
        shopMoney { amount currencyCode }
      }
    }
  }
}`;

export type TourOptions = {
  apiUrl?: string;
  adminUrl?: string;
  storefrontToken?: string;
  ownerKey?: string;
  log?: (line: string) => void;
};

export type TourResult = {
  apiVersion: string;
  completedOrder: boolean;
  depletedGiftCard: boolean;
  orderName: string | null;
  thanksUrl: string | null;
  adminVerified: boolean;
  adminOrderUrl: string | null;
};

export async function runTour(opts: TourOptions = {}): Promise<TourResult> {
  const apiUrl = (opts.apiUrl ?? process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
  const adminUrl = (opts.adminUrl ?? process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3713").replace(/\/+$/, "");
  const storefrontToken = opts.storefrontToken ?? process.env.ARCHWAY_STOREFRONT_TOKEN ?? "prototype-not-a-secret";
  const rawAdminKey = opts.ownerKey ?? process.env.ARCHWAY_OWNER_KEY ?? process.env.ARCHWAY_ADMIN_KEY;
  const ownerKey = rawAdminKey && rawAdminKey.startsWith("cmk_") ? rawAdminKey : undefined;
  const log = opts.log ?? ((line: string) => console.log(line));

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

  // Step 1: Discovery and readiness probes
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
  if (readyRes.ok) {
    const ready = (await readyRes.json().catch(() => null)) as { ok?: boolean } | null;
    if (ready && ready.ok === false) {
      throw new Error("Engine readiness check returned ok=false. Check: docker compose logs app db");
    }
    log("   Readiness     ok (PostgreSQL 18 + forced tenant RLS)");
  } else if (readyRes.status === 404) {
    log("   Readiness     skipped (older image tag without /ready)");
  } else {
    throw new Error(`GET /ready answered HTTP ${readyRes.status}. Check: docker compose logs app db`);
  }

  // Step 2: Storefront catalog query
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

  // Step 3: Build cart with WELCOME10, DEMO-GIFT-CARD-2026, and demo buyer identity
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
  const cart = identified.cartBuyerIdentityUpdate.cart ?? gifted.cartGiftCardCodesUpdate.cart ?? added.cartLinesAdd.cart;
  if (!cart) throw new Error("Cart mutation returned no cart");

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

  const amountDue = Number(cart.cost.totalAmount.amount);
  const cardDepleted = !appliedCard || Number(appliedCard.amountUsed.amount) <= 0;
  if (cardDepleted && amountDue > 0) {
    printDepletedFallback(`${DEMO_GIFT_CARD_CODE} balance is depleted or not seeded; ${formatMoney(cart.cost.totalAmount)} remains due`);
    return {
      apiVersion,
      completedOrder: false,
      depletedGiftCard: true,
      orderName: null,
      thanksUrl: null,
      adminVerified: false,
      adminOrderUrl: null,
    };
  }

  // Step 4: Complete the $0 hosted checkout by following checkoutUrl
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
    printDepletedFallback(reason);
    return {
      apiVersion,
      completedOrder: false,
      depletedGiftCard: true,
      orderName: null,
      thanksUrl: null,
      adminVerified: false,
      adminOrderUrl: null,
    };
  }

  let thanksUrl: string | null = null;
  let orderName: string | null = null;

  if (checkoutRes.status === 303 || checkoutRes.status === 302) {
    const location = checkoutRes.headers.get("location");
    if (!location) throw new Error(`Checkout redirect (HTTP ${checkoutRes.status}) had no Location header`);
    thanksUrl = new URL(location, cart.checkoutUrl).toString();
    const thanksRes = await fetch(thanksUrl, { headers: { accept: "text/html" } });
    if (!thanksRes.ok) {
      throw new Error(`Order thank-you page answered HTTP ${thanksRes.status}`);
    }
    const thanksHtml = await thanksRes.text();
    orderName = extractOrderNameFromHtml(thanksHtml);

    if (!orderName) {
      const sessionId = new URL(thanksUrl).searchParams.get("session_id");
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

    log(`4. Checkout      $0 order placed${orderName ? ` (${orderName})` : ""} via hosted checkout (HTTP ${checkoutRes.status})`);
    log(`   Thank-you URL ${thanksUrl}`);
  } else if (checkoutRes.ok) {
    log("4. Checkout      hosted payment page rendered (HTTP 200; payment provider is configured on this server)");
    log(`   Checkout URL  ${cart.checkoutUrl}`);
    if (!ownerKey) {
      log("5. Admin API     skipped (set ARCHWAY_OWNER_KEY to verify orders via Admin GraphQL)");
      log("   Next:         ARCHWAY_OWNER_KEY=<cmk_...> node examples/tour.ts");
    }
    return {
      apiVersion,
      completedOrder: false,
      depletedGiftCard: false,
      orderName: null,
      thanksUrl: null,
      adminVerified: false,
      adminOrderUrl: null,
    };
  } else {
    const body = (await checkoutRes.text().catch(() => "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    throw new Error(`Hosted checkout answered HTTP ${checkoutRes.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
  }

  // Step 5: Optional Admin GraphQL verification (plain fetch, zero dependencies)
  if (!ownerKey) {
    log("5. Admin API     skipped (export ARCHWAY_OWNER_KEY to verify via Admin GraphQL)");
    log("   Next:         ARCHWAY_OWNER_KEY=<cmk_...> node examples/tour.ts");
    return {
      apiVersion,
      completedOrder: true,
      depletedGiftCard: false,
      orderName,
      thanksUrl,
      adminVerified: false,
      adminOrderUrl: null,
    };
  }

  const adminRes = await admin<{ orders: { nodes: AdminOrder[] } }>(ADMIN_ORDERS_QUERY);
  const nodes = adminRes.data.orders.nodes;
  const matched = (orderName ? nodes.find((o) => o.name === orderName) : undefined) ?? nodes[0];
  if (!matched) {
    throw new Error("Admin GraphQL returned no orders after checkout completion");
  }
  const resolvedName = matched.name || orderName || "#order";
  const orderRef = matched.name.replace(/^#/, "") || matched.legacyResourceId || matched.id.split("/").pop() || "";
  const adminOrderUrl = `${adminUrl}/orders/${encodeURIComponent(orderRef)}`;
  const totalText = formatMoney(matched.totalPriceSet?.shopMoney);
  const statusText = matched.displayFinancialStatus ?? "PAID";
  log(`5. Admin API     Order ${resolvedName}  ${totalText}  ${statusText}  (${formatCost(adminRes.extensions?.cost)})`);
  log(`   Merchant UI   ${adminOrderUrl}`);

  return {
    apiVersion,
    completedOrder: true,
    depletedGiftCard: false,
    orderName: resolvedName,
    thanksUrl,
    adminVerified: true,
    adminOrderUrl,
  };
}

if (import.meta.main) {
  try {
    await runTour();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
