// CORRECT4: three things an agent key without customer_pii could still learn from the admin REST API, each read through the real routes as that agent, as an
// agent that holds the scope, and as the owner (who keeps everything). Orders are made the way production makes them: a cart, a checkout, Stripe's completed event.
//   1. GET /orders/:id returned a purchased gift card's whole code; every reader now gets its last four characters.
//   2. GET /orders/:id returned a checkout session id (`cs_...`, the key to the buyer's receipt page) as a transaction's stripeObjectId.
//   3. ?email= and ?query= on /orders and /customers confirmed a customer's address, and a substring search spelled it out a letter at a time.
//   4. A webhook an agent without customer_pii subscribed to was sent the email, the addresses, the note, the line properties and the payment link.
//   5. The checkout link a UCP or ACP agent is handed (continue_url), opened again after the buyer paid in the browser, redirected to the buyer's
//      receipt: the session id, the buyer's email and address and, for a day, a gift card's whole code. It answers with the paid card instead:
//      only the browser that paid holds the cookie that opens the receipt (src/checkout/done-cookie.ts), and the link never sets one.
import assert from "node:assert/strict";
import { createHash, randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { carts, checkouts, orderGiftCards, orders, shops } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { setLogSink } from "../ops/log.ts";
import { deliverWebhooks } from "../events/webhooks.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { createKey } from "./keys.ts";

type Json = any;
let t: Awaited<ReturnType<typeof testDatabase>>;
let app: Json; let shop: Shop; let stripe: FakeStripe;
let owner = ""; let agent = ""; let scoped = ""; let staffId = "";
const EVENTS = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };
let giftOrder: typeof orders.$inferSelect; let freeOrder: typeof orders.$inferSelect; let paidOrder: typeof orders.$inferSelect;
const FREE_EMAIL = "carla.quimby@example.com";
const PAID_EMAIL = "dmitri.volkov@example.com";

const get = async (key: string, path: string) => {
  const res: Response = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { headers: { authorization: `Bearer ${key}` } });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Json };
};

async function place(sessionPaymentIntent: string | null, email: string, lines: { variant: Shop["A"]; quantity: number }[]) {
  const co = await beginCheckout(app, shop, stripe, lines, [], email);
  const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId: shop.orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor), email, paymentIntent: sessionPaymentIntent }));
  assert.equal((await deliver(app, shop.orgId, event)).status, 200);
  const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, co.sessionId)));
  return order;
}

before(async () => {
  setLogSink(() => {});
  t = await testDatabase("agentleaks");
  shop = await seedShop(t.db, { stockA: 20 });
  stripe = new FakeStripe();
  app = await createApp(t.db, fakeDeps(stripe), {
    admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
  } as Json);
  const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
  staffId = staff.id;
  owner = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
  agent = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id })).key;
  const scopedKey = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Support Agent", onBehalfOf: staff.id });
  scoped = scopedKey.key;
  await t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where org_id = $1 and id = $2", [shop.orgId, scopedKey.id]);

  // B (10.00) is a gift card product; A moves to a product of its own (the same setup as src/edge/gift-card-products.test.ts).
  const hat = randomUUIDv7();
  await t.pool.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, $2, 101, 'hat', 'Hat')", [shop.orgId, hat]);
  await t.pool.query("update base.cm__variants set product_id = $3 where org_id = $1 and id = $2", [shop.orgId, shop.A.id, hat]);
  await t.pool.query("update base.cm__products set is_gift_card = true where org_id = $1 and id = (select product_id from base.cm__variants where org_id = $1 and id = $2)", [shop.orgId, shop.B.id]);
  giftOrder = await place("pi_leaks_gift", "gift.buyer@example.com", [{ variant: shop.B, quantity: 1 }]);
  // Stripe sent no payment intent: the order's transaction is named by the checkout session, as a free or an unpaid session's is.
  freeOrder = await place(null, FREE_EMAIL, [{ variant: shop.A, quantity: 1 }]);
  paidOrder = await place("pi_leaks_paid", PAID_EMAIL, [{ variant: shop.A, quantity: 2 }]);
});
after(async () => { await t?.drop(); });

describe("a purchased gift card's code", () => {
  test("every reader gets its last four characters, never the code", async () => {
    const [row] = await t.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, shop.orgId), eq(orderGiftCards.orderId, giftOrder.id)));
    assert.ok(row && row.code.length > 4, "the order bought one gift card");
    for (const [who, key] of [["owner", owner], ["agent without customer_pii", agent], ["agent with customer_pii", scoped]] as const) {
      const r = await get(key, `/orders/${giftOrder.number}`);
      assert.equal(r.status, 200, who);
      assert.equal(r.body.purchasedGiftCards.length, 1, who);
      assert.equal(r.body.purchasedGiftCards[0].lastCharacters, row.code.replace(/-/g, "").slice(-4), who);
      assert.equal(r.body.purchasedGiftCards[0].lastCharacters.length, 4, who);
      assert.ok(!("code" in r.body.purchasedGiftCards[0]), `${who}: no code field`);
      assert.ok(!r.text.includes(row.code), `${who}: the code is not in the answer`);
    }
  });
});

describe("a checkout session id", () => {
  test("is hidden from an agent without customer_pii wherever a transaction names it, and shown to everyone else", async () => {
    const ids = (r: Json) => r.body.paymentTransactions.map((x: Json) => x.stripeObjectId);
    const owners = await get(owner, `/orders/${freeOrder.number}`);
    assert.ok(ids(owners).some((id: string) => id?.startsWith("cs_")), "the order's transaction is named by the checkout session");
    assert.ok((await get(scoped, `/orders/${freeOrder.number}`)).text.includes(freeOrder.stripeCheckoutSessionId!), "an agent with customer_pii reads it");
    const hidden = await get(agent, `/orders/${freeOrder.number}`);
    assert.ok(ids(hidden).every((id: string | null) => id === null || !id.startsWith("cs_")), "an agent without it does not");
    assert.ok(!hidden.text.includes(freeOrder.stripeCheckoutSessionId!), "the id is nowhere in the answer");
    // A payment intent opens nothing: it still shows, so an agent can match a payment to Stripe.
    assert.deepEqual(ids(await get(agent, `/orders/${paidOrder.number}`)), ["pi_leaks_paid"]);
  });
});

describe("a search by email or by name", () => {
  const found = (r: Json) => r.body.orders.map((o: Json) => o.number);
  test("on /orders an agent without customer_pii matches nothing by email, nothing by a part of an email or a name, and still finds an order by its number", async () => {
    for (const [label, path] of [["email", `/orders?email=${FREE_EMAIL}`], ["query by email", `/orders?query=${FREE_EMAIL}`], ["q by a part of the email", "/orders?q=carla"], ["query by two letters of the email", "/orders?query=qu"], ["query by the customer's name", "/orders?query=lovelace"]] as const) {
      assert.deepEqual(found(await get(agent, path)), [], `agent, ${label}`);
    }
    assert.deepEqual(found(await get(agent, `/orders?query=${paidOrder.number}`)), [paidOrder.number], "the order's number still finds it");
    assert.deepEqual(found(await get(agent, "/orders?query=hat")), [], "a word that is in no order's name, tag or SKU finds nothing (and the call is not refused)");
    for (const [who, key] of [["owner", owner], ["agent with customer_pii", scoped]] as const) {
      assert.deepEqual(found(await get(key, `/orders?email=${FREE_EMAIL}`)), [freeOrder.number], `${who}, email`);
      assert.deepEqual(found(await get(key, "/orders?query=carla")), [freeOrder.number], `${who}, part of the email`);
      assert.ok(found(await get(key, "/orders?query=lovelace")).length >= 3, `${who}, the customer's name`);
    }
  });

  test("on /customers an agent without customer_pii is told there is no customer for an email, and a search by email or name finds none", async () => {
    const [{ id }] = (await t.pool.query("select id from base.cm__customers where org_id = $1 and lower(email) = $2", [shop.orgId, FREE_EMAIL])).rows;
    assert.deepEqual((await get(agent, `/customers?email=${FREE_EMAIL}`)).body, { customer: null });
    assert.deepEqual((await get(agent, "/customers?email=nobody.at.all@example.com")).body, { customer: null }, "the same answer for an address that has no customer");
    for (const q of ["carla", "quimby", FREE_EMAIL, "lovelace"]) assert.deepEqual((await get(agent, `/customers?q=${q}`)).body.customers, [], `agent, q=${q}`);
    assert.deepEqual((await get(agent, `/customers?q=${id}`)).body.customers.map((c: Json) => c.id), [id], "an id still finds the customer");
    for (const [who, key] of [["owner", owner], ["agent with customer_pii", scoped]] as const) {
      assert.equal((await get(key, `/customers?email=${FREE_EMAIL}`)).body.customer?.id, id, `${who}, email`);
      assert.deepEqual((await get(key, "/customers?q=carla")).body.customers.map((c: Json) => c.id), [id], `${who}, q`);
    }
  });
});

describe("a webhook subscription", () => {
  const sent: { url: string; topic: string; body: string }[] = [];
  const sink = (async (url: unknown, init: { body?: unknown; headers?: HeadersInit }) => {
    sent.push({ url: String(url), topic: String(new Headers(init.headers).get("x-shopify-topic")), body: String(init.body) });
    return new Response("", { status: 200 });
  }) as unknown as typeof fetch;
  const send = (key: string, method: string, path: string, body?: unknown) => app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
    method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(async (r: Response) => ({ status: r.status, body: JSON.parse(await r.text()) as Json }));
  const SECRET_TEXT = "PROPWORDS Happy birthday Ada";
  const subscribe = async (key: string, uri: string, topics: string[]) => {
    for (const topic of topics) {
      const made = await send(key, "POST", "/webhooks", { topic, webhookSubscription: { uri } });
      if (made.status === 202) assert.equal((await send(owner, "POST", `/approvals/${made.body.requestId}/approve`, {})).status, 200, "a person approves what an agent asks");
      else assert.equal(made.status, 201, JSON.stringify(made.body));
    }
  };
  const TOPICS = ["orders/create", "orders/paid", "draft_orders/create", "draft_orders/update"];

  test("is sent the personal fields only when its maker may read them: the owner and an agent with customer_pii do, an agent without it does not", async () => {
    await subscribe(owner, "https://owner-sink.example/hook", TOPICS);
    await subscribe(scoped, "https://scoped-sink.example/hook", TOPICS);
    await subscribe(agent, "https://agent-sink.example/hook", TOPICS);
    const flag = async (url: string) => (await t.pool.query("select distinct personal_data from base.cm__webhook_subscriptions where org_id = $1 and callback_url = $2", [shop.orgId, url])).rows.map((r) => r.personal_data);
    assert.deepEqual([await flag("https://owner-sink.example/hook"), await flag("https://scoped-sink.example/hook"), await flag("https://agent-sink.example/hook")], [[true], [true], [false]], "recorded when the subscription is made");

    const draft = (await send(owner, "POST", "/draft-orders", { email: "draft.buyer@example.com", note: "phone order from Ada", lineItems: [{ variantId: shop.A.id, quantity: 1 }] })).body.draftOrder;
    assert.ok((await send(owner, "POST", `/draft-orders/${draft.id}/complete`, { expectedVersion: draft.version })).status < 300);
    const co = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1, attributes: [{ key: "Gift message", value: SECRET_TEXT }] }], [], "ada.secret@example.com");
    assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId: shop.orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor), email: "ada.secret@example.com", paymentIntent: "pi_leaks_hook" })))).status, 200);
    for (let i = 0; i < 3; i++) await deliverWebhooks(t.db, EVENTS as Json, { fetch: sink, now: new Date(Date.now() + 1000 * (i + 1)) });

    const at = (host: string) => sent.filter((m) => m.url.startsWith(`https://${host}.example`));
    for (const host of ["owner-sink", "scoped-sink"]) {
      const bodies = at(host).map((m) => m.body).join("\n");
      for (const needle of ["ada.secret@example.com", "Lovelace", SECRET_TEXT, "draft.buyer@example.com", "phone order from Ada", "+14165550100"]) assert.ok(bodies.includes(needle), `${host} is sent ${needle}`);
      assert.ok(/"invoice_url":"https:/.test(bodies), `${host} is sent the draft order's payment link`);
    }
    const hidden = at("agent-sink");
    assert.ok(hidden.length >= 4, `the agent's address is still told of the events (${hidden.length} sent)`);
    const all = hidden.map((m) => m.body).join("\n");
    for (const needle of ["ada.secret@example.com", "Lovelace", "Ada", SECRET_TEXT, "PROPWORDS", "draft.buyer@example.com", "phone order from Ada", "+14165550100", "1 Main St", "M5V 1A1"]) assert.ok(!all.includes(needle), `the agent is not sent ${needle}`);
    assert.ok(!/"invoice_url":"https:/.test(all), "nor the payment link");
    assert.ok(hidden.some((m) => m.topic === "orders/create" && /"total_price":"/.test(m.body)), "an order's money still arrives");
  });
});

describe("an agent's checkout link (continue_url) of a cart the buyer paid in the browser", () => {
  test("names no session, no gift card code and no email when the agent opens it again", async () => {
    const token = "agent-leaks-storefront-token";
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    const email = "ucp.gift.buyer@example.com";
    const res = await app.request("/api/ucp/mcp", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_cart", arguments: { meta: { "ucp-agent": { profile: "https://agent.example/p.json" } }, cart: { line_items: [{ item: { id: shop.B.gid }, quantity: 1 }], buyer: { email } } } } }),
    });
    const link = new URL(((await res.json()) as Json).result.structuredContent.continue_url);
    const [cart] = await t.db.select().from(carts).where(and(eq(carts.orgId, shop.orgId), eq(carts.token, link.pathname.split("/").pop()!)));
    assert.ok([200, 303].includes((await app.request(`${link.pathname}${link.search}`)).status), "the buyer's checkout starts");
    const [co] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.id, orgId: shop.orgId, sessionId: co.stripeSessionId!, amountTotal: Number(co.totalMinor), email, paymentIntent: "pi_leaks_ucp_gift" }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, co.id)));
    const [gift] = await t.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, shop.orgId), eq(orderGiftCards.orderId, order.id)));

    const again: Response = await app.request(`${link.pathname}${link.search}`);
    const body = await again.text();
    assert.equal(again.status, 409);
    assert.equal(again.headers.get("location"), null);
    assert.deepEqual(again.headers.getSetCookie(), [], "no cookie");
    assert.ok(!body.includes(co.stripeSessionId!), "no session id");
    assert.ok(!body.includes(gift.code), "no gift card code");
    assert.ok(!body.includes(email), "no email");
  });
});
