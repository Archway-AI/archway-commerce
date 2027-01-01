// One physical item in the seeded demo shop. The gift card pays the whole order, including shipping.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

type Money = { amount: string; currencyCode: string };
type Variant = { id: string; availableForSale: boolean; requiresShipping: boolean; price: Money };
type Cart = {
  checkoutUrl: string;
  cost: { totalAmount: Money };
  discountCodes: { code: string; applicable: boolean }[];
  appliedGiftCards: { lastCharacters: string; amountUsed: Money }[];
};
type Order = {
  id: string;
  name: string;
  email: string;
  displayFinancialStatus: string;
  totalPriceSet: { shopMoney: Money };
  totalRefundedSet: { shopMoney: Money };
  lineItems: { nodes: { id: string; quantity: number }[] };
  fulfillmentOrders: { nodes: { id: string }[] };
};
type Payload<T> = T & { userErrors: { message: string }[] };

function checked<T>(payload: Payload<T>): T {
  if (payload.userErrors.length) throw new Error(payload.userErrors.map(e => e.message).join(", "));
  return payload;
}

// Read the engine's quoted HTML attributes, including escaped query strings.
function attributes(tag: string) {
  const escapes: Record<string, string> = { amp: "&", quot: '"', "#39": "'", lt: "<", gt: ">" };
  return Object.fromEntries(Array.from(tag.matchAll(/\s([\w-]+)=(["'])(.*?)\2/gs), ([, key, , value]) =>
    [key.toLowerCase(), value.replace(/&(amp|quot|#39|lt|gt);/g, (_, entity) => escapes[entity])]));
}

async function confirm(checkoutUrl: string) {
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
  // Carry the demo checkout's cookies only across these same-origin requests.
  const cookies = new Map<string, string>();
  function remember(response: Response) {
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0];
      cookies.set(pair.split("=")[0], pair);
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

export async function run(api: string, owner: string, token = "prototype-not-a-secret") {
  const email = `demo+${randomUUID()}@example.com`;
  async function graphql<T>(scope: "storefront" | "admin", query: string, variables = {}, key?: string) {
    const admin = scope === "admin";
    const response = await fetch(new URL(`${admin ? "/admin" : ""}/api/2026-10/graphql.json`, api), {
      method: "POST", redirect: "error",
      headers: {
        "Content-Type": "application/json",
        [admin ? "X-Shopify-Access-Token" : "X-Shopify-Storefront-Access-Token"]: admin ? owner : token,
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
    .filter(v => v.availableForSale && v.requiresShipping && Number(v.price.amount) > 0)
    .sort((a, b) => Number(a.price.amount) - Number(b.price.amount))[0];
  assert(variant, "No shippable variant available");
  const deliveryAddress = {
    firstName: "Demo", lastName: "Buyer", address1: "150 Elgin St",
    city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4",
  };
  const created = await graphql<{ cartCreate: Payload<{ cart: Cart | null }> }>("storefront", `
    mutation Create($input: CartInput!) {
      cartCreate(input: $input) {
        cart {
          checkoutUrl cost { totalAmount { amount currencyCode } }
          discountCodes { code applicable }
          appliedGiftCards { lastCharacters amountUsed { amount currencyCode } }
        }
        userErrors { message }
      }
    }`, { input: {
      lines: [{ merchandiseId: variant.id, quantity: 1 }],
      buyerIdentity: { email, countryCode: "CA", deliveryAddressPreferences: [{ deliveryAddress }] },
      discountCodes: ["WELCOME10"], giftCardCodes: ["DEMO-GIFT-CARD-2026"],
    } });
  const { cart } = checked(created.cartCreate);
  assert(cart, "Missing cart");
  assert(cart.discountCodes.some(d => d.code === "WELCOME10" && d.applicable), "WELCOME10 did not apply");
  assert(cart.appliedGiftCards.some(g => g.lastCharacters === "2026" && Number(g.amountUsed.amount) > 0), "Missing demo gift card");
  assert.equal(Number(cart.cost.totalAmount.amount), 0, "Gift card did not cover the cart");

  const name = await confirm(cart.checkoutUrl);
  const { orders } = await graphql<{ orders: { nodes: Order[] } }>("admin", `
    query PaidOrder($query: String!) {
      orders(first: 2, query: $query) { nodes {
        id name email displayFinancialStatus
        totalPriceSet { shopMoney { amount currencyCode } }
        totalRefundedSet { shopMoney { amount currencyCode } }
        lineItems(first: 2) { nodes { id quantity } }
        fulfillmentOrders(first: 2) { nodes { id } }
      } }
    }`, { query: `name:"${name}" email:"${email}"` });
  const order = orders.nodes.find(o => o.name === name && o.email === email);
  assert(order, `No matching order for receipt ${name} and buyer`);
  assert.equal(order.displayFinancialStatus, "PAID");
  assert.equal(Number(order.totalRefundedSet.shopMoney.amount), 0);
  assert(Number(order.totalPriceSet.shopMoney.amount) > 0);
  assert.equal(order.lineItems.nodes.length, 1);
  assert.equal(order.lineItems.nodes[0].quantity, 1);
  assert.equal(order.fulfillmentOrders.nodes.length, 1);
  console.log(`${name} PAID. Fulfilling one item.`);

  const shipped = await graphql<{ fulfillmentCreate: Payload<{ fulfillment: { status: string; totalQuantity: number } | null }> }>("admin", `
    mutation Ship($fulfillment: FulfillmentInput!) {
      fulfillmentCreate(fulfillment: $fulfillment) {
        fulfillment { status totalQuantity } userErrors { message }
      }
    }`, { fulfillment: {
      notifyCustomer: false,
      lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: order.fulfillmentOrders.nodes[0].id }],
    } }, `ship-${order.id}`);
  const { fulfillment } = checked(shipped.fulfillmentCreate);
  assert.equal(fulfillment?.status, "SUCCESS");
  assert.equal(fulfillment.totalQuantity, 1);

  const refundKey = `refund-${order.id}`;
  const refunded = await graphql<{ refundCreate: Payload<{ refund: { id: string } | null }> }>("admin", `
    mutation Refund($input: RefundInput!, $key: String!) {
      refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { message } }
    }`, { input: {
      orderId: order.id, notify: false, shipping: { fullRefund: true },
      refundLineItems: [{ lineItemId: order.lineItems.nodes[0].id, quantity: 1, restockType: "NO_RESTOCK" }],
    }, key: refundKey }, refundKey);
  assert(checked(refunded.refundCreate).refund?.id, "Missing refund");

  const { order: final } = await graphql<{ order: Pick<Order, "id" | "name" | "displayFinancialStatus" | "totalRefundedSet"> | null }>("admin", `
    query Verify($id: ID!) {
      order(id: $id) { id name displayFinancialStatus totalRefundedSet { shopMoney { amount currencyCode } } }
    }`, { id: order.id });
  assert.equal(final?.id, order.id);
  assert.equal(final.name, name);
  assert.equal(final.displayFinancialStatus, "REFUNDED");
  const total = final.totalRefundedSet.shopMoney;
  assert.deepEqual(total, order.totalPriceSet.shopMoney, "Refund must cover the original order total");
  console.log(`${name} REFUNDED ${total.amount} ${total.currencyCode} including shipping.`);
}

if (import.meta.main) {
  const owner = process.env.ARCHWAY_OWNER_KEY ?? process.env.ARCHWAY_ADMIN_KEY;
  if (!owner?.startsWith("cmk_")) throw new Error("Set ARCHWAY_OWNER_KEY to the demo owner key");
  await run(process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318", owner, process.env.ARCHWAY_STOREFRONT_TOKEN);
}
