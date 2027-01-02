import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

export type Money = { amount: string; currencyCode: string };
type Variant = { id: string; availableForSale: boolean; requiresShipping: boolean; price: Money };
type Cart = {
  checkoutUrl: string;
  cost: { totalAmount: Money };
  discountCodes: { code: string; applicable: boolean }[];
  appliedGiftCards: { lastCharacters: string; amountUsed: Money }[];
};
type FulfillmentOrderLineItem = { id: string; remainingQuantity: number; totalQuantity: number };
type FulfillmentOrderNode = {
  id: string;
  status: string;
  lineItems: { nodes: FulfillmentOrderLineItem[] };
};
type FulfillmentNode = { status: string; totalQuantity: number };
type Order = {
  id: string;
  name: string;
  email: string;
  displayFinancialStatus: string;
  displayFulfillmentStatus: string;
  totalPriceSet: { shopMoney: Money };
  currentTotalPriceSet: { shopMoney: Money };
  totalRefundedSet: { shopMoney: Money };
  lineItems: { nodes: { id: string; quantity: number }[] };
  fulfillmentOrders: { nodes: FulfillmentOrderNode[] };
  fulfillments?: FulfillmentNode[];
};
type Payload<T> = T & { userErrors: { message: string }[] };

export type RunOptions = {
  storefrontToken?: string;
  paymentMode?: "gift-card" | "stripe-test";
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  stripeApiBase?: string;
  orgId?: string;
  paymentTimeoutMs?: number;
  pollIntervalMs?: number;
};

export type RunSummary = {
  orderId: string;
  orderName: string;
  paymentMode: "gift-card" | "stripe-test";
  displayFinancialStatus: string;
  displayFulfillmentStatus: string;
  fulfilledQuantity: number;
  refundedQuantity: number;
  originalTotal: Money;
  currentTotal: Money;
  refundedTotal: Money;
};

const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
const THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);

export function currencyDecimals(currencyCode: string): number {
  const code = currencyCode.toUpperCase();
  if (ZERO_DECIMAL.has(code)) return 0;
  if (THREE_DECIMAL.has(code)) return 3;
  return 2;
}

export function parseMinor(money: Money): bigint {
  const decimals = currencyDecimals(money.currencyCode);
  const trimmed = money.amount.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) throw new Error(`Invalid money amount ${money.amount} ${money.currencyCode}`);
  const [, sign, whole, frac = ""] = match;
  if (frac.length > decimals) throw new Error(`Too many decimal places for ${money.currencyCode}: ${money.amount}`);
  const digits = `${whole}${frac.padEnd(decimals, "0")}`;
  const value = BigInt(digits);
  return sign === "-" ? -value : value;
}

function checked<T>(payload: Payload<T>): T {
  if (payload.userErrors.length) throw new Error(payload.userErrors.map(e => e.message).join(", "));
  return payload;
}

function attributes(tag: string) {
  const escapes: Record<string, string> = { amp: "&", quot: '"', "#39": "'", lt: "<", gt: ">" };
  return Object.fromEntries(Array.from(tag.matchAll(/\s([\w-]+)=(["'])(.*?)\2/gs), ([, key, , value]) =>
    [key.toLowerCase(), value.replace(/&(amp|quot|#39|lt|gt);/g, (_, entity) => escapes[entity])]));
}

function validateStripeTestKey(key: string | undefined): string {
  const trimmed = key?.trim() ?? "";
  if (!trimmed) throw new Error("Set STRIPE_SECRET_KEY=sk_test_... when running with --stripe-test");
  if (/^(?:sk|rk)_live_/.test(trimmed)) throw new Error("Refusing to run --stripe-test with a live Stripe key");
  if (!trimmed.startsWith("sk_test_")) throw new Error("STRIPE_SECRET_KEY must start with sk_test_ for --stripe-test");
  return trimmed;
}

function signStripeWebhook(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${signature}`;
}

async function confirmZeroBalance(checkoutUrl: string): Promise<string> {
  const checkout = new URL(checkoutUrl);
  const review = await fetch(checkout, { redirect: "manual", headers: { accept: "text/html" } });
  assert.equal(review.status, 200, "Expected a checkout review. A redirect on GET may already have placed an order.");
  assert.match(review.headers.get("content-type") ?? "", /^text\/html\b/i, "Expected HTML review");
  const html = await review.text();
  const forms = Array.from(html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi))
    .map(([, tag, fields]) => ({ attrs: attributes(tag), fields }))
    .filter(form => form.attrs.method?.toLowerCase() === "post" && form.attrs.action);
  assert.equal(forms.length, 1, "Expected one confirmation form");
  const [form] = forms;
  const target = new URL(form.attrs.action, checkout);
  assert.equal(target.origin, checkout.origin, "Unexpected confirmation origin");
  const body = new URLSearchParams();
  for (const [tag] of form.fields.matchAll(/<input\b[^>]*>/gi)) {
    const field = attributes(tag);
    if (field.type?.toLowerCase() === "hidden" && field.name) body.append(field.name, field.value ?? "");
  }
  const headers = new Headers({ origin: checkout.origin, accept: "text/html" });
  const cookies = new Map<string, string>();
  function remember(response: Response) {
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0]!;
      cookies.set(pair.split("=")[0]!, pair);
    }
    if (cookies.size) headers.set("cookie", [...cookies.values()].join("; "));
  }
  remember(review);
  const result = await fetch(target, { method: "POST", headers, body, redirect: "manual" });
  assert.equal(result.status, 303, "Confirmation must redirect to the receipt");
  const location = result.headers.get("location");
  assert(location, "Missing receipt location");
  const thanks = new URL(location, target);
  assert.equal(thanks.origin, checkout.origin);
  assert.equal(thanks.pathname, "/orders/thanks");
  assert(thanks.searchParams.get("session_id")?.startsWith("free_"), "Expected a zero-balance receipt");
  remember(result);
  const receipt = await fetch(thanks, { headers, redirect: "manual" });
  assert.equal(receipt.status, 200);
  const name = /id="order-number"[^>]*>\s*(#\d+)\s*</.exec(await receipt.text())?.[1];
  assert(name, "Missing demo order number on receipt");
  return name;
}

async function stripeRequest<T>(
  stripeApiBase: string,
  stripeKey: string,
  method: "GET" | "POST",
  path: string,
  params?: URLSearchParams,
  idempotencyKey?: string,
): Promise<T> {
  const response = await fetch(`${stripeApiBase.replace(/\/+$/, "")}${path}`, {
    method,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${stripeKey}`,
      ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    ...(params ? { body: params } : {}),
  });
  const body = await response.json().catch(() => ({})) as T & { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(`Stripe API ${method} ${path} failed with HTTP ${response.status}: ${body.error?.message ?? "request failed"}`);
  }
  return body;
}

type StripeSessionPayload = {
  id: string;
  livemode: boolean;
  mode: string;
  status: string;
  amount_total: number | null;
  currency: string | null;
  url?: string | null;
  payment_intent?: string | { id?: string } | null;
  metadata?: Record<string, string>;
};

async function resolveOwnerOrgId(api: string, owner: string, hint?: string): Promise<string> {
  if (hint) return hint;
  const meRes = await fetch(new URL("/admin/v1/me", api), {
    headers: { Authorization: `Bearer ${owner}` },
    redirect: "error",
  });
  if (!meRes.ok) throw new Error(`GET /admin/v1/me failed with HTTP ${meRes.status}`);
  const me = await meRes.json().catch(() => ({})) as { orgId?: string };
  assert(me.orgId, "Could not resolve orgId from /admin/v1/me");
  return me.orgId;
}

async function completeStripeTestCheckout(
  api: string,
  owner: string,
  checkoutUrl: string,
  email: string,
  expectedCurrency: string,
  paymentTimeoutMs: number,
  options: Required<Pick<RunOptions, "stripeApiBase">> & Pick<RunOptions, "stripeSecretKey" | "stripeWebhookSecret" | "orgId">,
): Promise<{ sessionId: string; paymentIntentId: string | null; mode: "synthetic-webhook" | "browser"; orgId?: string }> {
  const stripeKey = validateStripeTestKey(options.stripeSecretKey);
  const visit = await fetch(new URL(checkoutUrl), { redirect: "manual", headers: { accept: "text/html" } });
  const html = await visit.text();
  const location = visit.headers.get("location") ?? "";
  const sessionId =
    (visit.status === 303 ? /\b(cs_test_[A-Za-z0-9_]+)\b/.exec(location)?.[1] : null)
    ?? (visit.status === 200 ? /(cs_test_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*?)_secret_/.exec(html)?.[1] : null);
  assert(sessionId, `Expected a Stripe test-mode Checkout Session ID from ${checkoutUrl} (HTTP ${visit.status})`);

  const session = await stripeRequest<StripeSessionPayload>(
    options.stripeApiBase,
    stripeKey,
    "GET",
    `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
  );
  assert.equal(session.livemode, false, "Refusing live Stripe checkout session");
  assert.equal(session.mode, "payment", "Expected payment mode Checkout Session");
  assert.equal(session.status, "open", `Expected open Stripe Checkout Session, got ${session.status}`);
  assert(typeof session.amount_total === "number" && session.amount_total > 0, "Stripe Checkout Session must have a positive amount_total");
  assert.equal(session.currency?.toUpperCase(), expectedCurrency.toUpperCase(), "Stripe Checkout Session currency mismatch");

  if (!options.stripeWebhookSecret) {
    console.log(
      `Browser Stripe sandbox mode (no STRIPE_WEBHOOK_SECRET): complete Checkout Session ${session.id} at ${session.url ?? checkoutUrl}. Polling up to ${Math.round(paymentTimeoutMs / 1000)}s for order settlement with zero synthetic charges.`,
    );
    return {
      sessionId: session.id,
      paymentIntentId: null,
      mode: "browser",
      orgId: session.metadata?.org_id ?? options.orgId,
    };
  }

  console.log(
    `Synthetic Stripe webhook mode (STRIPE_WEBHOOK_SECRET set): confirming test PaymentIntent and delivering signed checkout.session.completed for session ${session.id}.`,
  );
  const intentParams = new URLSearchParams({
    amount: String(session.amount_total),
    currency: session.currency!,
    payment_method: "pm_card_visa",
    confirm: "true",
    "automatic_payment_methods[enabled]": "true",
    "automatic_payment_methods[allow_redirects]": "never",
    "metadata[archway_example]": "storefront-to-refund",
    "metadata[checkout_session_id]": session.id,
  });
  for (const [k, v] of Object.entries(session.metadata ?? {})) {
    intentParams.set(`metadata[${k}]`, v);
  }
  const intent = await stripeRequest<{ id: string; livemode: boolean; status: string }>(
    options.stripeApiBase,
    stripeKey,
    "POST",
    "/v1/payment_intents",
    intentParams,
    `example-pi-${session.id}`,
  );
  assert.equal(intent.livemode, false, "Refusing live Stripe PaymentIntent");
  assert.equal(intent.status, "succeeded", `Expected succeeded test PaymentIntent, got ${intent.status}`);

  const orgId = await resolveOwnerOrgId(api, owner, session.metadata?.org_id ?? options.orgId);
  const eventPayload = JSON.stringify({
    id: `evt_example_${randomUUID().replace(/-/g, "")}`,
    object: "event",
    api_version: "2024-06-20",
    livemode: false,
    type: "checkout.session.completed",
    data: {
      object: {
        id: session.id,
        object: "checkout.session",
        livemode: false,
        mode: "payment",
        status: "complete",
        payment_status: "paid",
        amount_total: session.amount_total,
        currency: session.currency,
        payment_intent: intent.id,
        customer_details: { email },
        metadata: session.metadata ?? {},
      },
    },
  });
  const webhookRes = await fetch(new URL(`/webhooks/stripe/${encodeURIComponent(orgId)}`, api), {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "Stripe-Signature": signStripeWebhook(eventPayload, options.stripeWebhookSecret),
    },
    body: eventPayload,
  });
  if (!webhookRes.ok) {
    throw new Error(`Stripe webhook delivery to /webhooks/stripe/${orgId} failed with HTTP ${webhookRes.status}`);
  }

  return { sessionId: session.id, paymentIntentId: intent.id, mode: "synthetic-webhook", orgId };
}

async function verifyBrowserSessionPaymentLink(
  api: string,
  owner: string,
  stripeApiBase: string,
  stripeKey: string,
  sessionId: string,
  orderName: string,
  orgIdHint?: string,
): Promise<string> {
  const completed = await stripeRequest<StripeSessionPayload>(
    stripeApiBase,
    stripeKey,
    "GET",
    `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
  );
  assert.equal(completed.livemode, false, "Refusing live Stripe checkout session");
  assert.equal(completed.status, "complete", `Expected completed Stripe Checkout Session ${sessionId}, got ${completed.status}`);
  const sessionPi = typeof completed.payment_intent === "string" ? completed.payment_intent : completed.payment_intent?.id;
  assert(sessionPi, `Completed Stripe Checkout Session ${sessionId} did not return a payment_intent ID`);

  const orgId = await resolveOwnerOrgId(api, owner, orgIdHint ?? completed.metadata?.org_id);
  const orderNumber = orderName.replace(/^#/, "");
  const restRes = await fetch(new URL(`/admin/v1/orgs/${encodeURIComponent(orgId)}/orders/${encodeURIComponent(orderNumber)}`, api), {
    headers: { Authorization: `Bearer ${owner}`, Accept: "application/json" },
    redirect: "error",
  });
  if (!restRes.ok) throw new Error(`GET /admin/v1/orgs/${orgId}/orders/${orderNumber} failed with HTTP ${restRes.status}`);
  const detail = await restRes.json() as {
    paymentTransactions?: { provider?: string; stripeObjectId?: string | null; providerPaymentId?: string | null }[];
  };
  const matchedTx = detail.paymentTransactions?.find(
    (tx) => tx.provider === "stripe" && (tx.stripeObjectId === sessionPi || tx.providerPaymentId === sessionPi),
  );
  assert(matchedTx, `Order ${orderName} paymentTransactions do not reference completed session PaymentIntent ${sessionPi}`);
  return sessionPi;
}

function normalizeOptions(tokenOrOptions?: string | RunOptions): RunOptions {
  if (typeof tokenOrOptions === "string") return { storefrontToken: tokenOrOptions };
  return tokenOrOptions ?? {};
}

export async function run(api: string, owner: string, tokenOrOptions?: string | RunOptions): Promise<RunSummary> {
  const options = normalizeOptions(tokenOrOptions);
  const paymentMode = options.paymentMode ?? "gift-card";
  const storefrontToken = options.storefrontToken ?? "prototype-not-a-secret";
  const stripeApiBase = options.stripeApiBase ?? "https://api.stripe.com";
  if (paymentMode === "stripe-test") validateStripeTestKey(options.stripeSecretKey);

  const email = `demo+${randomUUID()}@example.com`;
  async function graphql<T>(scope: "storefront" | "admin", query: string, variables = {}, key?: string) {
    const admin = scope === "admin";
    const response = await fetch(new URL(`${admin ? "/admin" : ""}/api/2026-10/graphql.json`, api), {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        [admin ? "X-Shopify-Access-Token" : "X-Shopify-Storefront-Access-Token"]: admin ? owner : storefrontToken,
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw new Error(`${scope} HTTP ${response.status}`);
    const { data, errors } = await response.json() as { data?: T; errors?: { message: string }[] };
    if (errors?.length || !data) throw new Error(`${scope} GraphQL failed: ${JSON.stringify(errors)}`);
    return data;
  }

  const catalog = await graphql<{ products: { nodes: { variants: { nodes: Variant[] } }[] } }>("storefront", `
    query Catalog {
      products(first: 20) { nodes { variants(first: 5) {
        nodes { id availableForSale requiresShipping price { amount currencyCode } }
      } } }
    }`);
  const variant = catalog.products.nodes.flatMap(p => p.variants.nodes)
    .filter(v => v.availableForSale && v.requiresShipping && parseMinor(v.price) > 0n)
    .sort((a, b) => {
      const diff = parseMinor(a.price) - parseMinor(b.price);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    })[0];
  assert(variant, "No shippable variant available");

  const deliveryAddress = {
    firstName: "Demo",
    lastName: "Buyer",
    address1: "150 Elgin St",
    city: "Ottawa",
    province: "ON",
    country: "CA",
    zip: "K2P 1L4",
  };
  const cartInput = {
    lines: [{ merchandiseId: variant.id, quantity: 2 }],
    buyerIdentity: { email, countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress }] },
    discountCodes: ["WELCOME10"],
    ...(paymentMode === "gift-card" ? { giftCardCodes: ["DEMO-GIFT-CARD-2026"] } : {}),
  };

  const created = await graphql<{ cartCreate: Payload<{ cart: Cart | null }> }>("storefront", `
    mutation Create($input: CartInput!) {
      cartCreate(input: $input) {
        cart {
          checkoutUrl
          cost { totalAmount { amount currencyCode } }
          discountCodes { code applicable }
          appliedGiftCards { lastCharacters amountUsed { amount currencyCode } }
        }
        userErrors { message }
      }
    }`, { input: cartInput });
  const { cart } = checked(created.cartCreate);
  assert(cart, "Missing cart");
  assert(cart.discountCodes.some(d => d.code === "WELCOME10" && d.applicable), "WELCOME10 did not apply");

  const paymentTimeoutMs = options.paymentTimeoutMs ?? 30_000;
  let expectedOrderName: string | null = null;
  let stripeCheckout: Awaited<ReturnType<typeof completeStripeTestCheckout>> | null = null;
  if (paymentMode === "gift-card") {
    assert(
      cart.appliedGiftCards.some(g => g.lastCharacters === "2026" && parseMinor(g.amountUsed) > 0n),
      "Missing demo gift card",
    );
    assert.equal(parseMinor(cart.cost.totalAmount), 0n, "Gift card did not cover the two-unit cart");
    expectedOrderName = await confirmZeroBalance(cart.checkoutUrl);
  } else {
    assert(parseMinor(cart.cost.totalAmount) > 0n, "Expected a positive balance due for --stripe-test");
    stripeCheckout = await completeStripeTestCheckout(api, owner, cart.checkoutUrl, email, cart.cost.totalAmount.currencyCode, paymentTimeoutMs, {
      stripeApiBase,
      stripeSecretKey: options.stripeSecretKey,
      stripeWebhookSecret: options.stripeWebhookSecret,
      orgId: options.orgId,
    });
  }

  const orderQuery = expectedOrderName ? `name:"${expectedOrderName}" email:"${email}"` : `email:"${email}"`;
  const deadline = Date.now() + paymentTimeoutMs;
  const pollIntervalMs = options.pollIntervalMs ?? 200;
  let order: Order | undefined;

  while (true) {
    const { orders } = await graphql<{ orders: { nodes: Order[] } }>("admin", `
      query PaidOrder($query: String!) {
        orders(first: 2, query: $query) { nodes {
          id name email displayFinancialStatus displayFulfillmentStatus
          totalPriceSet { shopMoney { amount currencyCode } }
          currentTotalPriceSet { shopMoney { amount currencyCode } }
          totalRefundedSet { shopMoney { amount currencyCode } }
          lineItems(first: 2) { nodes { id quantity } }
          fulfillmentOrders(first: 2) { nodes {
            id status
            lineItems(first: 2) { nodes { id remainingQuantity totalQuantity } }
          } }
        } }
      }`, { query: orderQuery });
    order = orders.nodes.find(o => o.email === email && (!expectedOrderName || o.name === expectedOrderName));
    if (order || paymentMode === "gift-card" || Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }

  assert(order, `No matching order for ${expectedOrderName ?? email}`);
  if (stripeCheckout?.mode === "browser") {
    await verifyBrowserSessionPaymentLink(
      api,
      owner,
      stripeApiBase,
      validateStripeTestKey(options.stripeSecretKey),
      stripeCheckout.sessionId,
      order.name,
      stripeCheckout.orgId,
    );
  }
  const originalTotal = order.totalPriceSet.shopMoney;
  const originalTotalMinor = parseMinor(originalTotal);
  assert.equal(order.displayFinancialStatus, "PAID");
  assert.equal(order.displayFulfillmentStatus, "UNFULFILLED");
  assert.equal(parseMinor(order.totalRefundedSet.shopMoney), 0n);
  assert.equal(parseMinor(order.currentTotalPriceSet.shopMoney), originalTotalMinor);
  assert(originalTotalMinor > 0n);
  assert.equal(order.lineItems.nodes.length, 1);
  assert.equal(order.lineItems.nodes[0]!.quantity, 2, "Expected a 2-unit order line");
  assert.equal(order.fulfillmentOrders.nodes.length, 1);
  const fo = order.fulfillmentOrders.nodes[0]!;
  assert.equal(fo.lineItems.nodes.length, 1);
  const foLine = fo.lineItems.nodes[0]!;
  assert.equal(foLine.totalQuantity, 2);
  assert.equal(foLine.remainingQuantity, 2);
  console.log(`${order.name} PAID (${paymentMode}, 2 units, ${originalTotal.amount} ${originalTotal.currencyCode}). Fulfilling 1 of 2 units.`);

  const shipped = await graphql<{ fulfillmentCreate: Payload<{ fulfillment: FulfillmentNode | null }> }>("admin", `
    mutation PartialShip($fulfillment: FulfillmentInput!) {
      fulfillmentCreate(fulfillment: $fulfillment) {
        fulfillment { status totalQuantity }
        userErrors { message }
      }
    }`, {
      fulfillment: {
        notifyCustomer: false,
        lineItemsByFulfillmentOrder: [{
          fulfillmentOrderId: fo.id,
          fulfillmentOrderLineItems: [{ id: foLine.id, quantity: 1 }],
        }],
      },
    }, `ship-partial-${order.id}`);
  const { fulfillment } = checked(shipped.fulfillmentCreate);
  assert.equal(fulfillment?.status, "SUCCESS");
  assert.equal(fulfillment.totalQuantity, 1, "Partial fulfillment must ship exactly 1 unit");

  const { order: partial } = await graphql<{
    order: Pick<Order, "id" | "displayFinancialStatus" | "displayFulfillmentStatus" | "fulfillmentOrders" | "fulfillments"> | null;
  }>("admin", `
    query AfterPartialFulfillment($id: ID!) {
      order(id: $id) {
        id displayFinancialStatus displayFulfillmentStatus
        fulfillments(first: 5) { status totalQuantity }
        fulfillmentOrders(first: 2) { nodes {
          id status
          lineItems(first: 2) { nodes { id remainingQuantity totalQuantity } }
        } }
      }
    }`, { id: order.id });
  assert.equal(partial?.id, order.id);
  assert.equal(partial.displayFinancialStatus, "PAID");
  assert.equal(partial.displayFulfillmentStatus, "PARTIALLY_FULFILLED", "Expected PARTIALLY_FULFILLED after shipping 1 of 2 units");
  const partialRemaining = partial.fulfillmentOrders.nodes.flatMap(n => n.lineItems.nodes).reduce((sum, item) => sum + item.remainingQuantity, 0);
  assert.equal(partialRemaining, 1, "Expected 1 unshipped unit remaining after partial fulfillment");
  const partialShippedUnits = (partial.fulfillments ?? []).filter(f => f.status === "SUCCESS").reduce((sum, f) => sum + f.totalQuantity, 0);
  assert.equal(partialShippedUnits, 1, "Expected 1 shipped unit on the order");

  const refundKey = `refund-partial-${order.id}`;
  const refunded = await graphql<{
    refundCreate: Payload<{ refund: { id: string; totalRefundedSet: { shopMoney: Money } } | null }>;
  }>("admin", `
    mutation PartialRefund($input: RefundInput!, $key: String!) {
      refundCreate(input: $input) @idempotent(key: $key) {
        refund { id totalRefundedSet { shopMoney { amount currencyCode } } }
        userErrors { message }
      }
    }`, {
      input: {
        orderId: order.id,
        notify: false,
        refundLineItems: [{ lineItemId: order.lineItems.nodes[0]!.id, quantity: 1, restockType: "CANCEL" }],
      },
      key: refundKey,
    }, refundKey);
  const { refund } = checked(refunded.refundCreate);
  assert(refund?.id, "Missing partial refund ID");
  const refundLegMoney = refund.totalRefundedSet.shopMoney;
  const refundLegMinor = parseMinor(refundLegMoney);
  assert(refundLegMinor > 0n, "Partial refund amount must be positive");
  assert.equal(refundLegMoney.currencyCode, originalTotal.currencyCode, "Partial refund currency must match order");

  const { order: final } = await graphql<{
    order: Pick<
      Order,
      "id" | "name" | "displayFinancialStatus" | "displayFulfillmentStatus" | "totalPriceSet" | "currentTotalPriceSet" | "totalRefundedSet" | "fulfillmentOrders" | "fulfillments"
    > | null;
  }>("admin", `
    query Verify($id: ID!) {
      order(id: $id) {
        id name displayFinancialStatus displayFulfillmentStatus
        totalPriceSet { shopMoney { amount currencyCode } }
        currentTotalPriceSet { shopMoney { amount currencyCode } }
        totalRefundedSet { shopMoney { amount currencyCode } }
        fulfillments(first: 5) { status totalQuantity }
        fulfillmentOrders(first: 2) { nodes {
          id status
          lineItems(first: 2) { nodes { id remainingQuantity totalQuantity } }
        } }
      }
    }`, { id: order.id });
  assert.equal(final?.id, order.id);
  assert.equal(final.name, order.name);
  assert.equal(final.displayFinancialStatus, "PARTIALLY_REFUNDED");
  assert.equal(
    final.displayFulfillmentStatus,
    "FULFILLED",
    "Cancelling the 1 unshipped unit leaves the 1 shipped unit fulfilled",
  );
  const remainingAfterCancel = final.fulfillmentOrders.nodes.flatMap(n => n.lineItems.nodes).reduce((sum, item) => sum + item.remainingQuantity, 0);
  assert.equal(remainingAfterCancel, 0, "Expected 0 unshipped units remaining after cancelling 1 unshipped unit");
  const shippedAfterCancel = (final.fulfillments ?? []).filter(f => f.status === "SUCCESS").reduce((sum, f) => sum + f.totalQuantity, 0);
  assert.equal(shippedAfterCancel, 1, "Expected the 1 shipped unit to remain fulfilled");

  const finalTotal = final.totalPriceSet.shopMoney;
  const currentTotal = final.currentTotalPriceSet.shopMoney;
  const refundedTotal = final.totalRefundedSet.shopMoney;
  assert.equal(finalTotal.currencyCode, originalTotal.currencyCode);
  assert.equal(currentTotal.currencyCode, originalTotal.currencyCode);
  assert.equal(refundedTotal.currencyCode, originalTotal.currencyCode);

  const finalTotalMinor = parseMinor(finalTotal);
  const currentTotalMinor = parseMinor(currentTotal);
  const refundedMinor = parseMinor(refundedTotal);
  assert.equal(finalTotalMinor, originalTotalMinor, "Original order total must stay unchanged");
  assert.equal(refundedMinor, refundLegMinor, "Order refunded total must match the partial refund leg");
  assert(refundedMinor > 0n && refundedMinor < originalTotalMinor, "Refund must be strictly partial");
  assert(currentTotalMinor > 0n, "Current total after partial refund must remain positive");
  assert.equal(
    currentTotalMinor + refundedMinor,
    originalTotalMinor,
    "Money conservation failed: currentTotal + totalRefunded must equal original total",
  );

  console.log(
    `${order.name} PARTIALLY_REFUNDED (${refundedTotal.amount} ${refundedTotal.currencyCode} refunded for 1 cancelled unit; ${currentTotal.amount} ${currentTotal.currencyCode} retained for 1 shipped unit).`,
  );

  return {
    orderId: order.id,
    orderName: order.name,
    paymentMode,
    displayFinancialStatus: final.displayFinancialStatus,
    displayFulfillmentStatus: final.displayFulfillmentStatus,
    fulfilledQuantity: shippedAfterCancel,
    refundedQuantity: 1,
    originalTotal,
    currentTotal,
    refundedTotal,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "stripe-test": { type: "boolean", default: false },
    },
  });
  const owner = process.env.ARCHWAY_OWNER_KEY ?? process.env.ARCHWAY_ADMIN_KEY;
  if (!owner?.startsWith("cmk_")) throw new Error("Set ARCHWAY_OWNER_KEY to the demo owner key");
  const rawTimeout = process.env.STRIPE_PAYMENT_TIMEOUT_MS?.trim();
  const parsedTimeout = rawTimeout ? Number.parseInt(rawTimeout, 10) : undefined;
  if (rawTimeout && (!Number.isInteger(parsedTimeout) || parsedTimeout! <= 0)) {
    throw new Error("STRIPE_PAYMENT_TIMEOUT_MS must be a positive integer number of milliseconds");
  }
  await run(process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318", owner, {
    storefrontToken: process.env.ARCHWAY_STOREFRONT_TOKEN,
    paymentMode: values["stripe-test"] ? "stripe-test" : "gift-card",
    stripeSecretKey: process.env.STRIPE_SECRET_KEY,
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    orgId: process.env.ARCHWAY_ORG_ID,
    paymentTimeoutMs: parsedTimeout,
  });
}
