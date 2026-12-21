// A shopper who opens the checkout link of a cart that was already paid goes to that order's thank-you page, not to a
// "We could not start your checkout" page. The link must carry the cart's secret key, the browser must hold the cart's completed-checkout cookie
// (receipt-cookie.test.ts), and the order must be one the thank-you page would show by its session id (not erased, inside the
// status-link window, a browser checkout of this server's payments shop). Otherwise the shopper reads a card that says the cart was paid for, and
// no session id leaves the server. The guards below hold the cookie, so they fail on the guard and not on a missing cookie.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { checkouts, orders } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { markCheckoutDone } from "./done-cookie.ts";
import { thanksLink } from "./origin.ts";
import { beginCheckout, deliver, fakeDeps, sessionObject, stripeEvent, testApp } from "./test-support.ts";

const DAY = 86_400_000;
const SECRET = "completed-cart-test-secret-0123456789abcdef";

describe("the checkout link of a cart that was paid", () => {
  let w: OrderWorld;
  /** The checkout server with the customer secret, which signs the completed-checkout cookie. */
  let app: ReturnType<typeof testApp>;
  let seq = 0;
  before(async () => {
    w = await orderWorld("paidcart");
    app = testApp(w.db, fakeDeps(w.stripe, { statusLinkSecret: SECRET }));
  });
  after(async () => { await w.done(); });

  async function paidCart() {
    const i = ++seq;
    const email = `paid${i}@example.com`;
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }], [], email);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_paidcart_${i}`,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    return { cart: started.cart, sessionId: started.sessionId, order };
  }
  const visit = (on: { request: (path: string, init?: RequestInit) => Response | Promise<Response> }, cart: { token: string; key: string }, o: { key?: string; cookie?: string } = {}) =>
    on.request(`/checkouts/cn/${cart.token}?key=${encodeURIComponent(o.key ?? cart.key)}`, o.cookie ? { headers: { cookie: o.cookie } } : {});
  /** The cookie the browser keeps from the order's thank-you page. */
  async function landOnThanks(sessionId: string, cartId: string) {
    const set = (await app.request(`/orders/thanks?session_id=${encodeURIComponent(sessionId)}`)).headers.getSetCookie().find((c) => c.startsWith(`cm_checkout_done_${cartId}=`));
    assert.ok(set, "the thank-you page sets the cart's cookie");
    return set.split(";")[0];
  }
  /** A valid cookie for the cart, as a browser that paid it holds. */
  async function held(cart: { id: string }) {
    const mint = new Hono().get("/", (c) => { markCheckoutDone(c, SECRET, { orgId: w.shop.orgId, cartId: cart.id }); return c.text(""); });
    return (await mint.request("/")).headers.getSetCookie()[0].split(";")[0];
  }
  /** A paid cart's card: it says the cart was paid for, sends nobody anywhere, and names no session. */
  const card = async (res: Response) => {
    const body = await res.text();
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("location"), null);
    assert.match(body, /already been paid/);
    assert.doesNotMatch(body, /cs_test_|pi_paidcart/);
  };

  test("goes to the order's thank-you page, and makes no new Stripe session", async () => {
    const { cart, sessionId } = await paidCart();
    const cookie = await landOnThanks(sessionId, cart.id);
    const sessions = w.stripe.sessions.size;
    const res = await visit(app, cart, { cookie });
    assert.equal(res.status, 303);
    const location = res.headers.get("location")!;
    assert.equal(location, thanksLink(w.checkout.checkoutOrigin, encodeURIComponent(sessionId)));
    assert.equal(w.stripe.sessions.size, sessions);
    const thanks = await w.app.request(new URL(location).pathname + new URL(location).search);
    assert.equal(thanks.status, 200);
    assert.match(await thanks.text(), /Your order is confirmed/);
  });

  test("a wrong key is the plain invalid-link page, with no session id", async () => {
    const { cart } = await paidCart();
    const res = await visit(app, cart, { key: "not-the-key", cookie: await held(cart) });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("location"), null);
    assert.doesNotMatch(await res.text(), /cs_test_/);
  });

  test("an erased customer's paid cart shows the card, not the order", async () => {
    const { cart, order } = await paidCart();
    await w.ok("POST", `/customers/${order.customerId}/privacy/redact`, { by: "owner", force: true });
    await card(await visit(app, cart, { cookie: await held(cart) }));
  });

  test("an order older than the status-link window shows the card", async () => {
    const { cart, order } = await paidCart();
    await w.db.update(orders).set({ placedAt: new Date(Date.now() - 91 * DAY) }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    await card(await visit(app, cart, { cookie: await held(cart) }));
  });

  test("an order an agent paid for (its key is no browser receipt) shows the card", async () => {
    const { cart, order } = await paidCart();
    await w.db.update(checkouts).set({ agentSource: "ucp" }).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, order.checkoutId!)));
    await w.t.pool.query("alter table base.cm__orders disable trigger user");
    try {
      await w.t.pool.query("update base.cm__orders set stripe_checkout_session_id = $1 where org_id = $2 and id = $3", [`free_${order.checkoutId}`, w.shop.orgId, order.id]);
      await w.t.pool.query("update base.cm__checkouts set stripe_session_id = $1 where org_id = $2 and id = $3", [`free_${order.checkoutId}`, w.shop.orgId, order.checkoutId]);
    } finally {
      await w.t.pool.query("alter table base.cm__orders enable trigger user");
    }
    const res = await visit(app, cart, { cookie: await held(cart) });
    const body = await res.text();
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("location"), null);
    assert.doesNotMatch(body, /free_/);
  });

  /** A cart whose first payment failed after its order was made: the order is cancelled and voided, and the cart can be paid again. */
  async function failedCart() {
    const i = ++seq;
    const email = `failed${i}@example.com`;
    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }], [], email);
    const session = { checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentStatus: "unpaid" as const, paymentIntent: `pi_paidcart_failed_${i}` };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", sessionObject(session)))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.async_payment_failed", sessionObject(session)))).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    assert.deepEqual([order.status, order.financialStatus, order.capturedMinor], ["cancelled", "voided", 0n]);
    return { cart: started.cart, email, i };
  }
  const isThanks = (res: Response) => (res.headers.get("location") ?? "").includes("/orders/thanks");

  test("a cart paid on a retry, after its first payment failed, goes to the paid order's thank-you page", async () => {
    const { cart, email, i } = await failedCart();
    assert.ok(!isThanks(await visit(w.app, cart)), "the shopper opens the link again and pays from a new session");
    const [retry] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
    const paid = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: retry.id, orgId: w.shop.orgId, sessionId: retry.stripeSessionId!, amountTotal: Number(retry.totalMinor), email, paymentIntent: `pi_paidcart_retry_${i}`,
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    const res = await visit(app, cart, { cookie: await landOnThanks(retry.stripeSessionId!, cart.id) });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), thanksLink(w.checkout.checkoutOrigin, encodeURIComponent(retry.stripeSessionId!)), "the paid order's receipt, not the cancelled one's");
  });

  test("a cart whose only order was cancelled by a failed payment is not sent to that order", async () => {
    const { cart } = await failedCart();
    const res = await visit(app, cart, { cookie: await held(cart) });
    assert.ok(!isThanks(res), `no receipt for a payment that failed: ${res.status} ${res.headers.get("location")}`);
  });

  test("a server that takes payments for another shop does not open the cart, and names no session", async () => {
    const { cart } = await paidCart();
    const other = testApp(w.db, fakeDeps(w.stripe, { paymentsShop: randomUUID(), statusLinkSecret: SECRET }));
    const res = await visit(other, cart, { cookie: await held(cart) });
    assert.notEqual(res.status, 303);
    assert.equal(res.headers.get("location"), null);
    assert.doesNotMatch(await res.text(), /cs_test_/);
  });
});
