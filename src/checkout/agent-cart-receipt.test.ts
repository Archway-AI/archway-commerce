// The checkout link of a paid cart sends the browser that paid to
// the order's thank-you page, by the cart's completed-checkout cookie that page set (receipt-cookie.test.ts). That page shows the buyer's email,
// address, card and, for a day, a gift card's full code, and its address is the Stripe session id. An agent (UCP, ACP or the Storefront API) that
// was handed the cart's link as its continue_url or checkoutUrl must never get it (governance/agent-read-leaks.test.ts items 1 and 2): it holds no
// cookie, so the link answers it with the paid card, with no Location, no session id and no cookie, however it came to hold the link and however
// the buyer paid. The buyer's own browser, which holds the cookie, still opens the receipt.
// A subscription's renewal orders hang on later checkouts of the same cart; the link still opens the order the shopper paid for.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, desc, eq } from "drizzle-orm";
import { agentCheckouts, carts, checkouts, orderGiftCards, orders, products, sellingPlans, variants } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, STOREFRONT_TOKEN, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { World } from "../subscriptions/test-support.ts";
import { thanksLink } from "./origin.ts";
import { beginCheckout, sessionObject, stripeEvent } from "./test-support.ts";

type Json = any;
/** The customer secret, which signs the completed-checkout cookie. */
const checkout = { statusLinkSecret: "agent-cart-receipt-test-secret-0123456789" };

/** The browser lands on the thank-you page and keeps the cart's cookie (`name=value`). */
async function landOnThanks(app: { request: (path: string) => Response | Promise<Response> }, sessionId: string, cartId: string) {
  const res = await app.request(`/orders/thanks?session_id=${encodeURIComponent(sessionId)}`);
  const set = res.headers.getSetCookie().find((c) => c.startsWith(`cm_checkout_done_${cartId}=`));
  assert.ok(set, `the thank-you page (${res.status}) sets the cart's cookie`);
  return set.split(";")[0];
}

describe("the checkout link of a paid cart an agent was handed", () => {
  let w: World;
  let restoreLog: () => void;
  let seq = 0;
  const card = { id: randomUUIDv7(), gid: "gid://shopify/ProductVariant/951", title: "$50" };
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agentcartlink", { flatShippingMinor: 0n, checkout });
    const productId = randomUUIDv7();
    await w.t.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: 950n, handle: "gift-card", title: "Gift card", isGiftCard: true });
    await w.t.db.insert(variants).values({ orgId: w.shop.orgId, id: card.id, legacyId: 951n, productId, title: "$50", position: 1, priceMinor: 5000n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  const ucp = async (tool: string, args: Json) => {
    const res = await w.app.request("/api/ucp/mcp", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": STOREFRONT_TOKEN },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name: tool, arguments: { meta: { "ucp-agent": { profile: "https://agent.example/p.json" } }, ...args } } }),
    });
    const json = (await res.json()) as Json;
    assert.ok(json.result?.structuredContent, JSON.stringify(json));
    return json.result.structuredContent as Json;
  };
  const acp = async (body: Json) => {
    const res = await w.app.request("/api/acp/checkout_sessions", {
      method: "POST",
      headers: { authorization: `Bearer ${STOREFRONT_TOKEN}`, "api-version": "2026-04-17", "acp-agent-profile": "https://agent.example/acp.json", "content-type": "application/json", "idempotency-key": `acp-${++seq}` },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as Json;
    assert.equal(res.status, 201, JSON.stringify(json));
    return json;
  };
  /** The agent checkout the last ACP call made (the tests run one at a time). */
  const newestAcp = async () => (await w.t.db.select().from(agentCheckouts).where(and(eq(agentCheckouts.orgId, w.shop.orgId), eq(agentCheckouts.protocol, "acp"))).orderBy(desc(agentCheckouts.createdAt), desc(agentCheckouts.id)).limit(1))[0];
  /** Opens the link: with `cookie`, from the browser that holds it; without, as an agent (or anyone else) holding only the link. */
  const open = (link: string, cookie?: string) => { const u = new URL(link, "http://x.test"); return w.app.request(`${u.pathname}${u.search}`, cookie ? { headers: { cookie } } : {}); };
  /** The receipt: a 303 to the session's thank-you page. */
  const receipt = (res: Response, sessionId: string) => {
    assert.equal(res.status, 303);
    const location = new URL(res.headers.get("location")!);
    assert.equal(`${location.pathname}${location.search}`, thanksLink("", encodeURIComponent(sessionId)));
  };
  /** The buyer opens the link in a browser and pays: Stripe's completed event for the checkout the page started, then the thank-you page. Returns the order, its gift card's code and the browser's cookie. */
  async function payInBrowser(link: string, cartId: string, email: string) {
    const res = await open(link);
    assert.ok(res.status === 200 || res.status === 303, `the buyer's checkout starts: ${res.status}`);
    const [c] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cartId), eq(checkouts.status, "open")));
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: c.id, orgId: w.shop.orgId, sessionId: c.stripeSessionId!, amountTotal: Number(c.totalMinor), email, paymentIntent: `pi_agentcart_${++seq}`,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, c.id)));
    const [issued] = await w.t.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id)));
    assert.ok(issued, "the order issued a gift card");
    return { order, checkout: c, code: issued.code, cookie: await landOnThanks(w.app, c.stripeSessionId!, cartId) };
  }
  /** The paid card: no redirect, no session id, no receipt. */
  const sealed = async (res: Response, o: { code: string; email: string }) => {
    const body = await res.text();
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("location"), null);
    assert.deepEqual(res.headers.getSetCookie(), [], "no cookie");
    assert.match(body, /already been paid/);
    assert.doesNotMatch(body, /cs_test_|pi_agentcart|free_|invoice:/);
    assert.ok(!body.includes(o.code), "no gift card code");
    assert.ok(!body.includes(o.email), "no buyer email");
  };

  test("a person's own paid cart still goes to its thank-you page", async () => {
    const email = "person@example.com";
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], email);
    const link = `/checkouts/cn/${started.cart.token}?key=${encodeURIComponent(started.cart.key)}`;
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_agentcart_${++seq}` }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    receipt(await open(link, await landOnThanks(w.app, started.sessionId, started.cart.id)), started.sessionId);
  });

  test("a browser checkout an agent started (cs_ session, agentSource set) shows the agent the card, with no code and no email", async () => {
    const email = "ucpbuyer@example.com";
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], email);
    const link = `/checkouts/cn/${started.cart.token}?key=${encodeURIComponent(started.cart.key)}`;
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_agentcart_${++seq}` }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, started.checkout.id)));
    const [issued] = await w.t.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id)));
    await w.t.db.update(checkouts).set({ agentSource: "ucp" }).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, started.checkout.id)));
    assert.match(order.stripeCheckoutSessionId!, /^cs_/);
    await sealed(await open(link), { code: issued.code, email });
    receipt(await open(link, await landOnThanks(w.app, started.sessionId, started.cart.id)), started.sessionId);
  });

  test("a cart a UCP agent made with create_cart (no agent checkout, no signature) shows the card after the buyer pays", async () => {
    const email = "ucpcart@example.com";
    const made = await ucp("create_cart", { cart: { line_items: [{ item: { id: card.gid }, quantity: 1 }], buyer: { email } } });
    assert.ok(made.continue_url, JSON.stringify(made));
    const token = new URL(made.continue_url).pathname.split("/").pop()!;
    const [cart] = await w.t.db.select().from(carts).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.token, token)));
    const paid = await payInBrowser(made.continue_url, cart.id, email);
    assert.equal(paid.checkout.agentSource, null, "the browser checkout of a create_cart cart carries no agent source");
    await sealed(await open(made.continue_url), { code: paid.code, email });
    receipt(await open(made.continue_url, paid.cookie), paid.checkout.stripeSessionId!);
  });

  test("a cart an agent made through the Storefront API: the agent's fetch of checkoutUrl, before and after the buyer pays, gets no cookie and no receipt", async () => {
    const email = "storefrontagent@example.com";
    const created = await w.storefront(`mutation($i: CartInput!) { cartCreate(input: $i) { cart { id checkoutUrl } userErrors { message } } }`,
      { i: { lines: [{ merchandiseId: card.gid, quantity: 1 }], buyerIdentity: { email } } });
    assert.deepEqual(created.json.data?.cartCreate?.userErrors, [], JSON.stringify(created.json));
    const checkoutUrl: string = created.json.data.cartCreate.cart.checkoutUrl;
    const token = new URL(checkoutUrl).pathname.split("/").pop()!;
    const [cart] = await w.t.db.select().from(carts).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.token, token)));
    const prefetch = await open(checkoutUrl);
    assert.equal(prefetch.status, 200, "the agent's fetch is the payment page");
    assert.deepEqual(prefetch.headers.getSetCookie(), [], "and sets no cookie");
    const agentSession = /data-session-id="([^"]+)"/.exec(await prefetch.text())![1];
    const paid = await payInBrowser(checkoutUrl, cart.id, email);
    assert.notEqual(paid.checkout.stripeSessionId, agentSession, "the buyer's visit ended the session the agent saw and paid a new one");
    const agentThanks = await w.app.request(`/orders/thanks?session_id=${encodeURIComponent(agentSession)}`);
    const agentBody = await agentThanks.text();
    assert.deepEqual(agentThanks.headers.getSetCookie(), [], "the agent's own session opens no receipt and sets no cookie");
    assert.ok(!agentBody.includes(paid.code) && !agentBody.includes(email), "no code, no email");
    await sealed(await open(checkoutUrl), { code: paid.code, email });
    receipt(await open(checkoutUrl, paid.cookie), paid.checkout.stripeSessionId!);
  });

  test("an ACP agent's continue_url shows the card after the buyer pays in the browser", async () => {
    const email = "acpbuyer@example.com";
    const created = await acp({ line_items: [{ id: card.gid, quantity: 1 }], buyer: { email } });
    const row = await newestAcp();
    const paid = await payInBrowser(created.continue_url, row.cartId, email);
    assert.equal(paid.checkout.agentSource, "acp");
    await sealed(await open(created.continue_url), { code: paid.code, email });
    receipt(await open(created.continue_url, paid.cookie), paid.checkout.stripeSessionId!);
  });

  test("an ACP checkout that expired before the buyer opened its continue_url still shows the card", async () => {
    const email = "acpexpired@example.com";
    const created = await acp({ line_items: [{ id: card.gid, quantity: 1 }], buyer: { email } });
    const newest = await newestAcp();
    await w.t.db.update(agentCheckouts).set({ expiresAt: new Date(Date.now() - 60_000) }).where(and(eq(agentCheckouts.orgId, w.shop.orgId), eq(agentCheckouts.id, newest.id)));
    const paid = await payInBrowser(created.continue_url, newest.cartId, email);
    assert.equal(paid.checkout.agentSource, null, "an expired agent checkout gives the browser checkout no agent source");
    await sealed(await open(created.continue_url), { code: paid.code, email });
    receipt(await open(created.continue_url, paid.cookie), paid.checkout.stripeSessionId!);
  });

  // Stripe says the session is complete before its webhook arrives. The link then ends the open checkout and finds the session paid, and follows
  // the rule of a cart already completed: the receipt only with the cookie, which the thank-you page set while the order was on its way.
  /** The buyer opens the link and pays on Stripe; the webhook has not arrived. Returns the open checkout. */
  async function paidOnStripeOnly(link: string, cartId: string) {
    const res = await open(link);
    assert.ok(res.status === 200 || res.status === 303, `the buyer's checkout starts: ${res.status}`);
    const [c] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cartId), eq(checkouts.status, "open")));
    w.stripe.complete(c.stripeSessionId!);
    return c;
  }
  async function webhook(c: typeof checkouts.$inferSelect, email: string) {
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.id, orgId: w.shop.orgId, sessionId: c.stripeSessionId!, amountTotal: Number(c.totalMinor), email, paymentIntent: `pi_agentcart_${++seq}` }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, c.id)));
    const [issued] = await w.t.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id)));
    return issued.code;
  }
  /** Before the webhook there is no order and no code yet: the card, with no redirect, no session id and no email. */
  const sealedEarly = async (res: Response, c: typeof checkouts.$inferSelect, email: string) => {
    const body = await res.text();
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("location"), null);
    assert.deepEqual(res.headers.getSetCookie(), [], "no cookie");
    assert.match(body, /already been paid/);
    assert.ok(!body.includes(c.stripeSessionId!), "no session id");
    assert.ok(!body.includes(email), "no buyer email");
  };

  test("a UCP create_cart link, paid on Stripe before the webhook, shows the card, then still the card once the webhook lands", async () => {
    const email = "ucpearly@example.com";
    const made = await ucp("create_cart", { cart: { line_items: [{ item: { id: card.gid }, quantity: 1 }], buyer: { email } } });
    const token = new URL(made.continue_url).pathname.split("/").pop()!;
    const [cart] = await w.t.db.select().from(carts).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.token, token)));
    const c = await paidOnStripeOnly(made.continue_url, cart.id);
    await sealedEarly(await open(made.continue_url), c, email);
    const cookie = await landOnThanks(w.app, c.stripeSessionId!, cart.id);
    receipt(await open(made.continue_url, cookie), c.stripeSessionId!);
    const code = await webhook(c, email);
    await sealed(await open(made.continue_url), { code, email });
    receipt(await open(made.continue_url, cookie), c.stripeSessionId!);
  });

  test("an ACP continue_url, paid on Stripe before the webhook, shows the card", async () => {
    const email = "acpearly@example.com";
    const created = await acp({ line_items: [{ id: card.gid, quantity: 1 }], buyer: { email } });
    const c = await paidOnStripeOnly(created.continue_url, (await newestAcp()).cartId);
    await sealedEarly(await open(created.continue_url), c, email);
    const code = await webhook(c, email);
    await sealed(await open(created.continue_url), { code, email });
    receipt(await open(created.continue_url, await landOnThanks(w.app, c.stripeSessionId!, c.cartId)), c.stripeSessionId!);
  });

  test("a person's own link, paid on Stripe before the webhook, still goes to the thank-you page", async () => {
    const email = "personearly@example.com";
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: card, quantity: 1 }], [], email);
    w.stripe.complete(started.sessionId);
    receipt(await open(`/checkouts/cn/${started.cart.token}?key=${encodeURIComponent(started.cart.key)}`, await landOnThanks(w.app, started.sessionId, started.cart.id)), started.sessionId);
  });
});

describe("the checkout link of a subscription cart that has renewed", () => {
  let w: World;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agentcartrenew", { flatShippingMinor: 0n, checkout });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  test("still opens the order the shopper paid for, not the newest renewal", async () => {
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://archway/SellingPlan/${plan.legacyId}` }]);
    const started = await startCheckout(w, cart);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, started.checkout.id, { id: "in_test_1", reason: "subscription_create", total: 0, intent: null })))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, started.checkout.id, { id: "in_renewal_1", total: 0, intent: null })))).status, 200);
    const [renewal] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, "in_renewal_1")));
    assert.equal(renewal.stripeCheckoutSessionId, "invoice:in_renewal_1");
    const [renewalCheckout] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, renewal.checkoutId!)));
    assert.equal(renewalCheckout.cartId, cart.id, "the renewal hangs on a checkout of the same cart");
    const cookie = await landOnThanks(w.app, started.sessionId, cart.id);
    const res = await w.app.request(`/checkouts/cn/${cart.token}?key=${encodeURIComponent(cart.key)}`, { headers: { cookie } });
    assert.equal(res.status, 303, (await res.clone().text()).slice(0, 200));
    assert.match(res.headers.get("location")!, new RegExp(`session_id=${encodeURIComponent(started.sessionId)}$`));
  });
});
