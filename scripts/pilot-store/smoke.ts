// The smoke journey over the pilot store: browse, filter, search, a cart with a variant, a bundle, a code and a gift card that pays part of the checkout,
// payment, a subscription cart and its contract,
// fulfilment, a partial refund, and a return that is received and restocked. It runs against an engine it starts itself on port 4818 (the lane's app port plus 100),
// over the pilot database, with the checkout test support's FakeStripe in place of Stripe: no real Stripe or Shopify call is made, and the Stripe webhooks are
// signed with the test secret and posted to the engine over HTTP like Stripe's. Everything the journey does to the shop goes through HTTP routes.
//   DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_ps node scripts/pilot-store/smoke.ts [--port 4818]
// Prints a pass/fail table and exits 1 if any step failed. Each run makes one order and one return more; it does not need a fresh database.
import { serve } from "@hono/node-server";
import { parseArgs } from "node:util";
import pg from "pg";
import { adminDepsFromEnv } from "../../src/admin/routes.ts";
import { FakeStripe, WEBHOOK_SECRET, chargeObject, fakeDeps, sessionObject, stripeEvent } from "../../src/checkout/test-support.ts";
import { signPayload } from "../../src/checkout/stripe.ts";
import { createDb } from "../../src/db/client.ts";
import { emailDepsFromEnv } from "../../src/email/config.ts";
import { createApp } from "../../src/server.ts";
import { outboxDepsFromEnv } from "../../src/webhooks/outbox.ts";
import { adminClient, DEFAULTS, readState } from "./lib.ts";

const { values } = parseArgs({ options: { port: { type: "string", default: "4818" } } });
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("Set DATABASE_URL");
const database = new URL(databaseUrl).pathname.slice(1);
const state = readState(database);
if (!state) throw new Error(`no builder key for ${database}: run scripts/pilot-store/build.ts first`);
const token = process.env.PILOT_STOREFRONT_TOKEN ?? DEFAULTS.storefrontToken;
const base = `http://127.0.0.1:${values.port}`;

const RUN = Date.now().toString(36); // ids made here must be new on every run: the engine keeps a record of each id it has seen
// ---- the engine under test ---------------------------------------------------------------------------
// FakeStripe numbers its refunds from 1 in every process, and the engine keeps each refund id it has seen: a rerun needs ids of its own.
class SmokeStripe extends FakeStripe {
  override async createRefund(params: Parameters<FakeStripe["createRefund"]>[0], key: string) {
    const made = await super.createRefund(params, key);
    const call = this.refundCalls.find((c) => c.key === key)!;
    if (!call.id.includes("smoke")) call.id = `re_smoke_${RUN}_${this.refundCalls.length}`;
    return { ...made, id: call.id };
  }
}
const stripe = new SmokeStripe();
const { pool: dbPool, db } = createDb(databaseUrl, 5);
const app = await createApp(db, fakeDeps(stripe, { publicUrl: base, storefrontUrl: base }), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
const server = serve({ fetch: app.fetch, port: Number(values.port), hostname: "127.0.0.1" });
const reader = new pg.Pool({ connectionString: databaseUrl, max: 2 }); // reads only

const admin = adminClient(base, state.orgId, state.key);
const gql = async (query: string, variables: Record<string, unknown> = {}) => {
  const res = await fetch(`${base}/api/2026-10/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token }, body: JSON.stringify({ query, variables }) });
  const body = (await res.json()) as { data?: any; errors?: unknown };
  if (body.errors) throw new Error(`GraphQL errors: ${JSON.stringify(body.errors).slice(0, 300)}`);
  return body.data;
};
const webhook = async (event: unknown) => {
  const body = JSON.stringify(event);
  const res = await fetch(`${base}/webhooks/stripe/${state.orgId}`, { method: "POST", body, headers: { "stripe-signature": signPayload(body, WEBHOOK_SECRET), "content-type": "application/json" } });
  if (res.status !== 200) throw new Error(`webhook answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
};

// ---- the steps ---------------------------------------------------------------------------------------
type Row = { step: string; ok: boolean; detail: string };
const rows: Row[] = [];
const step = async (name: string, run: () => Promise<string>) => {
  try { rows.push({ step: name, ok: true, detail: await run() }); } catch (e) { rows.push({ step: name, ok: false, detail: (e as Error).message.split("\n")[0].slice(0, 200) }); }
};
const must = (cond: unknown, message: string) => { if (!cond) throw new Error(message); };
const ctx: Record<string, any> = {};
const email = `smoke+${Date.now()}@example.com`;
let eventNo = 0;
const evt = (type: string, object: unknown) => stripeEvent(type, object, `evt_smoke_${RUN}_${++eventNo}`);

await step("browse a collection", async () => {
  const d = await gql(`{ collection(handle: "tees") { title products(first: 20) { nodes { handle title } } } }`);
  must(d.collection?.products.nodes.length >= 5, `tees has ${d.collection?.products.nodes.length} products`);
  return `tees: ${d.collection.products.nodes.length} products`;
});
await step("open a product", async () => {
  const d = await gql(`{ product(handle: "men-t-shirt") { title vendor productType availableForSale metafield(namespace: "custom", key: "material") { value } variants(first: 20) { nodes { id title sku availableForSale price { amount } compareAtPrice { amount } selectedOptions { name value } } } } }`);
  const p = d.product;
  must(p && p.variants.nodes.length >= 6, "the product has fewer than six variants");
  must(p.metafield?.value, "the custom field material is missing");
  ctx.tee = p.variants.nodes.find((v: any) => v.availableForSale);
  must(ctx.tee, "no variant is available");
  return `${p.title}: ${p.variants.nodes.length} variants, material ${p.metafield.value}, ${ctx.tee.sku} at ${ctx.tee.price.amount}`;
});
await step("filter by size and price", async () => {
  const d = await gql(`{ collection(handle: "sneakers") { products(first: 24, filters: [{ variantOption: { name: "Size", value: "9" } }, { price: { min: 50, max: 150 } }]) { nodes { handle } filters { label } } } }`);
  const n = d.collection.products.nodes.length;
  must(n >= 1, "no sneaker matched size 9 between 50 and 150");
  must(d.collection.products.filters.length >= 1, "the collection offers no filters");
  return `${n} sneakers in size 9 at 50 to 150; ${d.collection.products.filters.length} filters offered`;
});
await step("search", async () => {
  const d = await gql(`{ search(query: "hoodie", first: 10) { nodes { ... on Product { handle } } } predictiveSearch(query: "snea", limit: 5) { products { handle } } }`);
  must(d.search.nodes.length >= 2, "search for hoodie found fewer than two");
  must(d.predictiveSearch.products.length >= 1, "predictive search found nothing");
  return `hoodie: ${d.search.nodes.length} results; "snea": ${d.predictiveSearch.products.length} suggestions`;
});

// A gift card cannot pay for a subscription (Stripe bills the later periods), so the journey has two carts: a one-time cart that a gift card
// and the card on file share, and a subscription cart. Each run issues a card of its own, so a rerun does not depend on what the last one spent.
const GIFT_CODE = `SMOKEGIFT${RUN.toUpperCase()}`;
const GIFT_MINOR = 2000;
const deliveryAddress = { address1: "1 Pilot Way", city: "New York", provinceCode: "NY", countryCode: "US", zip: "10001" };
const cardBalance = async () => Number((await reader.query("select balance_minor from base.cm__gift_cards where org_id = $1 and last_characters = $2 order by created_at desc limit 1", [state.orgId, GIFT_CODE.slice(-4)])).rows[0]?.balance_minor);
const openCheckout = async (checkoutUrl: string) => {
  const url = new URL(checkoutUrl);
  const res = await fetch(`${base}${url.pathname}${url.search}`, { redirect: "manual" });
  must(res.status === 200 || res.status === 303, `checkout answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const cartToken = url.pathname.split("/").pop();
  const { rows: [c] } = await reader.query("select k.id, k.stripe_session_id, k.total_minor::text, k.gift_card_minor::text, k.mode from base.cm__checkouts k join base.cm__carts t on t.org_id = k.org_id and t.id = k.cart_id where k.org_id = $1 and t.token = $2 and k.status = 'open'", [state.orgId, cartToken]);
  must(c?.stripe_session_id, "no open checkout");
  return c;
};
const orderFor = async (who: string) => (await admin.get(`/orders?limit=10`)).orders.find((o: any) => o.email === who);

await step("add a variant and a bundle to a cart; apply a code and a gift card", async () => {
  await admin.ok("POST", "/gift-cards", { initialValue: (GIFT_MINOR / 100).toFixed(2), code: GIFT_CODE, note: `smoke ${RUN}` });
  const b = await gql(`{ product(handle: "travel-kit") { variants(first: 3) { nodes { id availableForSale } } } }`);
  ctx.bundle = b.product.variants.nodes.find((v: any) => v.availableForSale);
  must(ctx.bundle, "the bundle has no available variant");
  const d = await gql(`mutation($input: CartInput!) { cartCreate(input: $input) { cart { id checkoutUrl totalQuantity discountCodes { code applicable } appliedGiftCards { lastCharacters amountUsed { amount } } cost { subtotalAmount { amount } totalAmount { amount } } } userErrors { field message } } }`, {
    input: { lines: [{ merchandiseId: ctx.tee.id, quantity: 2 }, { merchandiseId: ctx.bundle.id, quantity: 1 }], discountCodes: ["WELCOME10"], giftCardCodes: [GIFT_CODE],
      buyerIdentity: { email, deliveryAddressPreferences: [{ deliveryAddress: { address1: deliveryAddress.address1, city: deliveryAddress.city, province: deliveryAddress.provinceCode, country: deliveryAddress.countryCode, zip: deliveryAddress.zip } }] } },
  });
  must(!d.cartCreate.userErrors.length, JSON.stringify(d.cartCreate.userErrors));
  const cart = d.cartCreate.cart;
  ctx.cart = cart;
  must(cart.totalQuantity === 3, `the cart holds ${cart.totalQuantity} items, not 3`);
  must(cart.discountCodes[0]?.applicable, "the code WELCOME10 was not applied");
  must(cart.appliedGiftCards[0]?.lastCharacters === GIFT_CODE.slice(-4), "the gift card was not applied");
  must(Number(cart.cost.subtotalAmount.amount) > 30, `the cart is too small (${cart.cost.subtotalAmount.amount}) for the card to leave Stripe a share`);
  return `3 items on 2 lines, subtotal ${cart.cost.subtotalAmount.amount}, total ${cart.cost.totalAmount.amount}, gift card ${cart.appliedGiftCards[0].lastCharacters} pays ${cart.appliedGiftCards[0].amountUsed.amount}`;
});
await step("start checkout: the gift card is held, Stripe charges the rest", async () => {
  const c = await openCheckout(ctx.cart.checkoutUrl);
  ctx.checkout = c;
  must(c.mode === "payment", `the checkout is in ${c.mode} mode`);
  must(Number(c.gift_card_minor) === GIFT_MINOR, `the card holds ${c.gift_card_minor}, not ${GIFT_MINOR}`);
  must(await cardBalance() === 0, "the card's balance was not held");
  return `checkout ${String(c.id).slice(0, 8)}: total ${(Number(c.total_minor) / 100).toFixed(2)}, gift card ${(GIFT_MINOR / 100).toFixed(2)}, Stripe ${((Number(c.total_minor) - GIFT_MINOR) / 100).toFixed(2)}`;
});
await step("pay (test path: the session completes)", async () => {
  const c = ctx.checkout;
  const due = Number(c.total_minor) - GIFT_MINOR;
  const offered: number[] = (stripe.sessions.get(c.stripe_session_id)!.params.shipping_options ?? []).map((o: any) => o.shipping_rate_data?.fixed_amount?.amount ?? 0);
  ctx.paymentIntent = `pi_smoke_${RUN}`;
  stripe.complete(c.stripe_session_id);
  await webhook(evt("checkout.session.completed", sessionObject({ checkoutId: c.id, orgId: state.orgId, sessionId: c.stripe_session_id, amountTotal: due, email, paymentIntent: ctx.paymentIntent, currency: "usd",
    address: { country: "US", state: "NY" }, ...(offered.length ? { shipping: { amount: offered[0], offered, pickedIndex: 0 } } : {}) })));
  const order = await orderFor(email);
  must(order, "no order was made for the checkout");
  ctx.order = order;
  must(order.financialStatus === "paid", `the order is ${order.financialStatus}`);
  const { rows: tenders } = await reader.query("select provider, amount_minor::text as amount from base.cm__payment_transactions where org_id = $1 and order_id = $2 order by provider", [state.orgId, order.id]);
  must(tenders.some((t) => t.provider === "gift_card" && Number(t.amount) === GIFT_MINOR), `the order has no gift card sale of ${GIFT_MINOR}: ${JSON.stringify(tenders)}`);
  must(tenders.some((t) => t.provider === "stripe" && Number(t.amount) === due), `the order has no Stripe sale of ${due}: ${JSON.stringify(tenders)}`);
  must(await cardBalance() === 0, "the card's balance is not spent");
  return `order #${order.number}, paid: gift card ${(GIFT_MINOR / 100).toFixed(2)} + Stripe ${(due / 100).toFixed(2)}`;
});
await step("a subscription cart checks out in subscription mode", async () => {
  const s = await gql(`{ product(handle: "soy-candle") { variants(first: 5) { nodes { id availableForSale } } sellingPlanGroups(first: 2) { nodes { name sellingPlans(first: 5) { nodes { id name } } } } } }`);
  const candle = s.product.variants.nodes.find((v: any) => v.availableForSale);
  const plan = s.product.sellingPlanGroups.nodes[0]?.sellingPlans.nodes[0];
  must(candle && plan, "the soy candle has no variant or no selling plan");
  ctx.subEmail = `smoke-sub+${Date.now()}@example.com`;
  const d = await gql(`mutation($input: CartInput!) { cartCreate(input: $input) { cart { id checkoutUrl lines(first: 5) { nodes { sellingPlanAllocation { sellingPlan { name } } } } } userErrors { field message } } }`, {
    input: { lines: [{ merchandiseId: candle.id, quantity: 1, sellingPlanId: plan.id }], buyerIdentity: { email: ctx.subEmail } },
  });
  must(!d.cartCreate.userErrors.length, JSON.stringify(d.cartCreate.userErrors));
  must(d.cartCreate.cart.lines.nodes.some((l: any) => l.sellingPlanAllocation), "no line is on a selling plan");
  const c = await openCheckout(d.cartCreate.cart.checkoutUrl);
  must(stripe.sessions.get(c.stripe_session_id)?.params.mode === "subscription", "the Stripe session is not in subscription mode");
  const total = Number(c.total_minor);
  const offered: number[] = (stripe.sessions.get(c.stripe_session_id)!.params.shipping_options ?? []).map((o: any) => o.shipping_rate_data?.fixed_amount?.amount ?? 0);
  const session = { ...sessionObject({ checkoutId: c.id, orgId: state.orgId, sessionId: c.stripe_session_id, amountTotal: total, email: ctx.subEmail, paymentIntent: null, currency: "usd", address: { country: "US", state: "NY" }, shipping: { amount: offered[0] ?? 0, offered: offered.length ? offered : [0], pickedIndex: 0 } }), mode: "subscription", subscription: `sub_smoke_${RUN}`, customer: "cus_smoke_1", invoice: `in_smoke_${RUN}` };
  stripe.complete(c.stripe_session_id);
  await webhook(evt("checkout.session.completed", session));
  const now = Math.floor(Date.now() / 1000);
  await webhook(evt("invoice.paid", { id: session.invoice, object: "invoice", billing_reason: "subscription_create", currency: "usd", total, amount_paid: total, amount_due: total, total_taxes: [], created: now, payment_intent: `pi_smoke_sub_${RUN}`,
    parent: { subscription_details: { subscription: session.subscription, metadata: { org_id: state.orgId, checkout_id: c.id } } }, lines: { data: [{ period: { start: now, end: now + 2_592_000 } }] } }));
  const order = await orderFor(ctx.subEmail);
  must(order?.financialStatus === "paid", `the subscription order is ${order?.financialStatus ?? "missing"}`);
  const { contracts } = await admin.get("/subscription-contracts?limit=20");
  const contract = (contracts ?? []).find((x: any) => x.stripeSubscriptionId === session.subscription || x.originOrderId === order.id);
  must(contract, "no contract for the subscription order");
  return `order #${order.number}, paid; contract ${contract.status}`;
});
await step("fulfil the order", async () => {
  const f = await admin.ok("POST", `/orders/${ctx.order.number}/fulfillments`, { trackingCompany: "Pilot Post", trackingNumber: `PP${Date.now() % 100000}`, trackingUrl: "https://track.example.com/pilot" });
  must(f.id || f.fulfillment, "no fulfilment came back");
  return "fulfilled in full with tracking";
});
await step("partial refund (25.00: the gift card first, then Stripe)", async () => {
  const r = await admin.call("POST", `/orders/${ctx.order.number}/refunds`, { amountMinor: GIFT_MINOR + 500, reason: "Smoke: goodwill" });
  must(r.status === 200 || r.status === 201 || r.status === 202, `refund answered ${r.status}: ${JSON.stringify(r.json).slice(0, 160)}`);
  must(await cardBalance() === GIFT_MINOR, `the card holds ${await cardBalance()}, not the ${GIFT_MINOR} given back`);
  must(stripe.refundCalls.length === 1 && stripe.refundCalls[0].params.amount === 500, "Stripe was not asked for 5.00");
  await webhook(evt("charge.refunded", chargeObject({ paymentIntent: ctx.paymentIntent, amountRefunded: 500, orgId: state.orgId, currency: "usd", refunds: [{ id: stripe.refundCalls[0].id, amount: 500, created: Math.floor(Date.now() / 1000) }] })));
  const o = await admin.get(`/orders/${ctx.order.number}`);
  must(o.order.financialStatus === "partially_refunded", `the order is ${o.order.financialStatus}`);
  return `${(GIFT_MINOR / 100).toFixed(2)} back on the gift card, 5.00 refunded by Stripe; the order is partially_refunded`;
});
await step("open a return, receive it and restock it", async () => {
  const o = await admin.get(`/orders/${ctx.order.number}`);
  const line = o.lines.find((l: any) => (l.sku ?? "").startsWith("PS-MENTSHIRT"));
  must(line, "the tee line is not on the order");
  const before = (await admin.get(`/inventory/levels?inventoryItemId=${line.variantId}`)).inventoryLevels.reduce((n: number, l: any) => n + l.onHand, 0);
  const ret = await admin.ok("POST", `/orders/${ctx.order.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "size_too_small" }], note: "Smoke return" });
  const returnId = ret.id ?? ret.return?.id;
  await admin.ok("POST", `/returns/${returnId}/approve`, {});
  const detail = (await admin.get(`/returns/${returnId}`));
  const rl = (detail.return ?? detail).returnLineItems ?? (detail.return ?? detail).lines;
  const items = rl.map((x: any) => ({ returnLineItemId: x.id, quantity: x.quantity }));
  const version = (detail.return ?? detail).version;
  const received = await admin.ok("POST", `/returns/${returnId}/receive`, { returnLineItems: items, expectedVersion: version });
  const v2 = (await admin.get(`/returns/${returnId}`)); const ver = (v2.return ?? v2).version;
  await admin.ok("POST", `/returns/${returnId}/restock`, { returnLineItems: items, expectedVersion: ver });
  const after = (await admin.get(`/inventory/levels?inventoryItemId=${line.variantId}`)).inventoryLevels.reduce((n: number, l: any) => n + l.onHand, 0);
  must(after === before + 1, `stock went from ${before} to ${after}, not up by one`);
  void received;
  return `return received and restocked; ${line.sku} on hand ${before} -> ${after}`;
});

// ---- the table ---------------------------------------------------------------------------------------
const width = Math.max(...rows.map((r) => r.step.length));
console.log(`\nSmoke journey against ${base} (${database})`);
for (const r of rows) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.step.padEnd(width)}  ${r.detail}`);
const failed = rows.filter((r) => !r.ok).length;
console.log(`\n${rows.length - failed} of ${rows.length} steps passed`);
server.close();
await reader.end();
await dbPool.end();
process.exit(failed ? 1 : 0);
