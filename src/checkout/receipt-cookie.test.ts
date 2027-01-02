// The checkout link of a paid cart opens the order's thank-you page only in the browser that completed the
// cart's checkout, which holds the cart's signed cookie (done-cookie.ts). That page shows the buyer's email, address, card and, for a day, a gift
// card's full code. The cookie is set only on the thank-you page, where the shopper's own browser lands after paying; never on the checkout link,
// so an agent that fetches the link it was handed (before or after the buyer pays) never holds one and sees the paid card.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { checkouts, orderGiftCards, orders, products, variants } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { markCheckoutDone } from "./done-cookie.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";
import { thanksLink } from "./origin.ts";

const SECRET = "receipt-cookie-test-secret-0123456789abcdef";
const DAY = 86_400_000;

describe("the completed-checkout cookie on the shopper's pages", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  let restoreLog: () => void;
  let seq = 0;
  const card = { id: randomUUIDv7(), gid: "gid://shopify/ProductVariant/961", title: "$50" };
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("receiptcookie");
    shop = await seedShop(t.db, { flatShippingMinor: 0n });
    const productId = randomUUIDv7();
    await t.db.insert(products).values({ orgId: shop.orgId, id: productId, legacyId: 960n, handle: "gift-card", title: "Gift card", isGiftCard: true });
    await t.db.insert(variants).values({ orgId: shop.orgId, id: card.id, legacyId: 961n, productId, title: "$50", position: 1, priceMinor: 5000n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
    await t.pool.query("update base.cm__variants set requires_shipping = false where org_id = $1", [shop.orgId]);
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe, { statusLinkSecret: SECRET }));
  });
  after(async () => { restoreLog(); await t.drop(); });

  const link = (cart: { token: string; key: string }) => `/checkouts/cn/${cart.token}?key=${encodeURIComponent(cart.key)}`;
  const thanks = (sessionId: string) => `/orders/thanks?session_id=${encodeURIComponent(sessionId)}`;
  /** A gift card bought and paid for in a browser checkout: Stripe's completed event has made its order. */
  async function paidCart(on = app) {
    const i = ++seq;
    const email = `cookie${i}@example.com`;
    const started = await beginCheckout(on, shop, stripe, [{ variant: card, quantity: 1 }], [], email);
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_cookie_${i}` }));
    assert.equal((await deliver(on, shop.orgId, event)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, started.checkout.id)));
    const [issued] = await t.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, shop.orgId), eq(orderGiftCards.orderId, order.id)));
    return { cart: started.cart, sessionId: started.sessionId, checkout: started.checkout, order, email, code: issued.code };
  }
  const cookieOf = (res: Response, cartId: string) => res.headers.getSetCookie().find((c) => c.startsWith(`cm_checkout_done_${cartId}=`));

  test("the thank-you page of a paid order sets the cart's cookie: HttpOnly, SameSite=Lax, Path=/, not Secure over http", async () => {
    const paid = await paidCart();
    const res = await app.request(thanks(paid.sessionId));
    assert.equal(res.status, 200);
    const set = cookieOf(res, paid.cart.id);
    assert.ok(set, `the cart's cookie: ${res.headers.getSetCookie()}`);
    assert.match(set, /; HttpOnly/);
    assert.match(set, /; SameSite=Lax/);
    assert.match(set, /; Path=\//);
    assert.doesNotMatch(set, /Secure/);
    assert.ok(!set.includes(paid.email) && !set.includes(paid.code) && !set.includes(SECRET), "no personal data, no code, no secret");
  });

  test("over https, or behind a proxy that says https, the cookie is Secure", async () => {
    const paid = await paidCart();
    assert.match(cookieOf(await app.request(`https://shop.test${thanks(paid.sessionId)}`), paid.cart.id)!, /; Secure/);
    assert.match(cookieOf(await app.request(thanks(paid.sessionId), { headers: { "x-forwarded-proto": "https" } }), paid.cart.id)!, /; Secure/);
  });

  test("the thank-you page before the webhook (Stripe says paid, no order yet) sets it too", async () => {
    const started = await beginCheckout(app, shop, stripe, [{ variant: card, quantity: 1 }], [], "early@example.com");
    stripe.complete(started.sessionId);
    const res = await app.request(thanks(started.sessionId));
    assert.ok(cookieOf(res, started.cart.id), `pending page ${res.status}`);
  });

  test("hosted checkout: the return from Stripe's page sets it", async () => {
    const hosted = testApp(t.db, fakeDeps(stripe, { statusLinkSecret: SECRET, checkoutUi: "hosted" }));
    const paid = await paidCart(hosted);
    assert.ok(cookieOf(await hosted.request(thanks(paid.sessionId)), paid.cart.id));
  });

  test("an unpaid session's thank-you page sets none: an agent that pre-fetched the page and opens it with that session id holds no cookie", async () => {
    const cart = await newCart(shop, [{ variant: card, quantity: 1 }], [], "prefetch@example.com");
    const prefetch = await app.request(link(cart));
    const agentSession = /data-session-id="([^"]+)"/.exec(await prefetch.text())![1];
    const waiting = await app.request(thanks(agentSession));
    assert.deepEqual(waiting.headers.getSetCookie(), [], `an open, unpaid session (${waiting.status}) sets no cookie`);
    stripe.sessions.get(agentSession)!.paymentStatus = "unpaid";
    assert.deepEqual((await app.request(thanks(agentSession))).headers.getSetCookie(), [], "nor while it is unpaid");
    stripe.complete(agentSession, "unpaid");
    assert.ok(cookieOf(await app.request(thanks(agentSession)), cart.id), "once it is paid by a delayed method (processing), it does");
  });

  test("the checkout link never sets it: an open cart, a paid cart, a free cart placed on that visit", async () => {
    const cart = await newCart(shop, [{ variant: card, quantity: 1 }], [], "open@example.com");
    const open = await app.request(link(cart));
    assert.equal(open.status, 200);
    assert.deepEqual(open.headers.getSetCookie(), []);
    const paid = await paidCart();
    assert.ok(cookieOf(await app.request(thanks(paid.sessionId)), paid.cart.id));
    const again = await app.request(link(paid.cart));
    assert.deepEqual(again.headers.getSetCookie(), [], "a paid cart's link");
    const free = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FREE"], "free@example.com");
    const review = await app.request(link(free));
    assert.equal(review.status, 200);
    assert.deepEqual(review.headers.getSetCookie(), [], "the GET review of a free cart never sets the cookie");
    const reviewHtml = await review.text();
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(reviewHtml)![1];
    const placed = await app.request(`/checkouts/cn/${free.token}/complete?key=${encodeURIComponent(free.key)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
    });
    assert.equal(placed.status, 303);
    assert.ok(cookieOf(placed, free.id), "the POST confirmation sets the cart's cookie");
    assert.ok(cookieOf(await app.request(new URL(placed.headers.get("location")!).pathname + new URL(placed.headers.get("location")!).search), free.id), "its thank-you page does");
  });

  test("no cookie for an unknown session, a checkout that was not completed, or the JSON status the page polls", async () => {
    assert.deepEqual((await app.request(thanks("cs_test_nosuchsession"))).headers.getSetCookie(), []);
    const started = await beginCheckout(app, shop, stripe, [{ variant: card, quantity: 1 }], [], "expired@example.com");
    await t.db.update(checkouts).set({ status: "expired" }).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, started.checkout.id)));
    const expired = await app.request(thanks(started.sessionId));
    assert.match(await expired.text(), /not completed|wasn't completed|was not completed/i);
    assert.deepEqual(expired.headers.getSetCookie(), []);
    const paid = await paidCart();
    const status = await app.request(`/orders/status?session_id=${encodeURIComponent(paid.sessionId)}`);
    assert.equal((await status.json() as { state: string }).state, "ready");
    assert.deepEqual(status.headers.getSetCookie(), []);
  });
  /** The `name=value` of the cart's cookie that the browser keeps from the thank-you page. */
  const keep = (res: Response, cartId: string) => { const set = cookieOf(res, cartId); assert.ok(set, `cookie for ${cartId}`); return set.split(";")[0]; };
  /** A cookie this server's secret signed, for any shop and cart and time: what a forger or an old browser could hold. */
  async function signed(cart: { orgId: string; cartId: string }, now = Date.now()) {
    const mint = new Hono().get("/", (c) => { markCheckoutDone(c, SECRET, cart, now); return c.text(""); });
    return (await mint.request("/")).headers.getSetCookie()[0].split(";")[0];
  }
  const visit = (cart: { token: string; key: string }, cookie?: string) => app.request(link(cart), cookie ? { headers: { cookie } } : {});
  const goesToReceipt = (res: Response, sessionId: string) => {
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), thanksLink(fakeDeps(stripe).checkoutOrigin, encodeURIComponent(sessionId)));
    assert.deepEqual(res.headers.getSetCookie(), []);
  };
  /** The branded paid card: no redirect, no session id, no receipt, no gift card code, no email, no cookie. */
  async function paidCard(res: Response, o: { sessionId: string; code?: string; email: string }) {
    const body = await res.text();
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("location"), null);
    assert.deepEqual(res.headers.getSetCookie(), []);
    assert.match(body, /already been paid/);
    assert.ok(!body.includes(o.sessionId), "no session id");
    assert.doesNotMatch(body, /cs_test_|free_|pi_cookie|Your order is confirmed/);
    if (o.code) assert.ok(!body.includes(o.code), "no gift card code");
    assert.ok(!body.includes(o.email), "no buyer email");
  }

  test("with the cookie from its thank-you page, the browser that paid goes to the receipt", async () => {
    const paid = await paidCart();
    const jar = keep(await app.request(thanks(paid.sessionId)), paid.cart.id);
    goesToReceipt(await visit(paid.cart, jar), paid.sessionId);
  });

  test("without the cookie, anyone holding the link (an agent it was handed) sees the paid card", async () => {
    const paid = await paidCart();
    await paidCard(await visit(paid.cart), paid);
  });

  test("a cart an agent started still opens its receipt in the buyer's browser that holds the cookie", async () => {
    const paid = await paidCart();
    await t.db.update(checkouts).set({ agentSource: "ucp" }).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, paid.checkout.id)));
    const jar = keep(await app.request(thanks(paid.sessionId)), paid.cart.id);
    goesToReceipt(await visit(paid.cart, jar), paid.sessionId);
    await paidCard(await visit(paid.cart), paid);
  });

  test("a changed, another shop's, another cart's or an expired cookie is the paid card", async () => {
    const paid = await paidCart();
    const other = await paidCart();
    const jar = keep(await app.request(thanks(paid.sessionId)), paid.cart.id);
    const [name, value] = jar.split("=");
    await paidCard(await visit(paid.cart, `${name}=${value.slice(0, -2)}${value.at(-2) === "A" ? "B" : "A"}${value.at(-1)}`), paid);
    await paidCard(await visit(paid.cart, await signed({ orgId: randomUUIDv7(), cartId: paid.cart.id })), paid);
    const otherCart = keep(await app.request(thanks(other.sessionId)), other.cart.id);
    await paidCard(await visit(paid.cart, `${name}=${otherCart.split("=")[1]}`), paid);
    await paidCard(await visit(paid.cart, await signed({ orgId: shop.orgId, cartId: paid.cart.id }, Date.now() - 31 * DAY)), paid);
    goesToReceipt(await visit(paid.cart, await signed({ orgId: shop.orgId, cartId: paid.cart.id }, Date.now() - 29 * DAY)), paid.sessionId);
  });

  test("two carts in one browser: each cookie opens its own cart's receipt and no other", async () => {
    const a = await paidCart();
    const b = await paidCart();
    const jarA = keep(await app.request(thanks(a.sessionId)), a.cart.id);
    await paidCard(await visit(b.cart, jarA), b);
    const jarB = keep(await app.request(thanks(b.sessionId)), b.cart.id);
    goesToReceipt(await visit(a.cart, `${jarA}; ${jarB}`), a.sessionId);
    goesToReceipt(await visit(b.cart, `${jarA}; ${jarB}`), b.sessionId);
  });

  test("paid on Stripe before the webhook: the receipt with the cookie, the paid card without, both before and after the webhook", async () => {
    const email = "window@example.com";
    const started = await beginCheckout(app, shop, stripe, [{ variant: card, quantity: 1 }], [], email);
    stripe.complete(started.sessionId);
    await paidCard(await visit(started.cart), { sessionId: started.sessionId, email });
    const jar = keep(await app.request(thanks(started.sessionId)), started.cart.id);
    goesToReceipt(await visit(started.cart, jar), started.sessionId);
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_cookie_window` }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    await paidCard(await visit(started.cart), { sessionId: started.sessionId, email });
    goesToReceipt(await visit(started.cart, jar), started.sessionId);
  });

  test("a free cart: the shopper who placed it keeps the receipt; a later visit without the cookie is the paid card", async () => {
    const email = "freerevisit@example.com";
    const free = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FREE"], email);
    const review = await visit(free);
    assert.equal(review.status, 200);
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(await review.text())![1];
    const placed = await app.request(`/checkouts/cn/${free.token}/complete?key=${encodeURIComponent(free.key)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
    });
    assert.equal(placed.status, 303);
    const where = new URL(placed.headers.get("location")!);
    const sessionId = where.searchParams.get("session_id")!;
    assert.match(sessionId, /^free_/);
    const jar = keep(await app.request(where.pathname + where.search), free.id);
    goesToReceipt(await visit(free, jar), sessionId);
    await paidCard(await visit(free), { sessionId, email });
  });

  test("a server with no customer secret sets no cookie and opens no receipt from the link", async () => {
    const bare = testApp(t.db, fakeDeps(stripe));
    const paid = await paidCart();
    assert.deepEqual((await bare.request(thanks(paid.sessionId))).headers.getSetCookie(), []);
    const jar = keep(await app.request(thanks(paid.sessionId)), paid.cart.id);
    const res = await bare.request(link(paid.cart), { headers: { cookie: jar } });
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("location"), null);
  });
});
