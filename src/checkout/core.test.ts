// The checkout core on its own: the same answers the web routes render, with no HTML in sight. A second front end (an agent's checkout) reads these.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { closingState, createSession, REFUSAL_STATUS } from "./core.ts";
import { FakeStripe, fakeDeps, newCart, seedShop, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

describe("checkout core", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  before(async () => { t = await testDatabase("core"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => { shop = await seedShop(t.db); stripe = new FakeStripe(); });

  test("a cart's secret pair starts a payment: a client secret and the priced checkout, and nothing rendered", async () => {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], []);
    const out = await createSession(t.db, fakeDeps(stripe), cart);
    assert.equal(out.kind, "payment");
    if (out.kind !== "payment") return;
    assert.match(out.clientSecret, /_secret_/);
    assert.equal(out.checkout.totalMinor, 2500n); // 20.00 and the 5.00 flat shipping
    assert.equal(out.checkout.currency, "CAD");
  });

  test("hosted checkout answers a redirect", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], []);
    const out = await createSession(t.db, fakeDeps(stripe, { checkoutUi: "hosted" }), cart);
    assert.equal(out.kind, "redirect");
    assert.ok(out.kind === "redirect" && out.url.startsWith("https://checkout.stripe.test/"));
  });

  test("refusals carry a reason the front end maps to its own status", async () => {
    const empty = await newCart(shop, [], []);
    const out = await createSession(t.db, fakeDeps(stripe), empty);
    assert.deepEqual(out, { kind: "refused", reason: "empty_cart", message: "Your cart is empty.", orgId: shop.orgId });
    assert.equal(REFUSAL_STATUS.empty_cart, 400);
    assert.equal((await createSession(t.db, fakeDeps(stripe), { token: "c1-nope", key: "x" })).kind, "refused");
    assert.deepEqual(await createSession(t.db, fakeDeps(stripe), { token: empty.token, key: undefined }), { kind: "refused", reason: "invalid_link", message: "This checkout link is not valid." });
  });

  test("without Stripe the core says it is not configured", async () => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], []);
    assert.deepEqual(await createSession(t.db, fakeDeps(stripe, { stripe: undefined }), cart), { kind: "not_configured" });
  });

  test("a session id says where its order stands", async () => {
    assert.deepEqual(await closingState(t.db, fakeDeps(stripe), "cs_unknown"), { kind: "unknown_session" });
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], []);
    const out = await createSession(t.db, fakeDeps(stripe), cart);
    assert.equal(out.kind, "payment");
    const sessionId = [...stripe.sessions.keys()][0];
    const open = await closingState(t.db, fakeDeps(stripe), sessionId);
    assert.deepEqual({ ...open, lines: undefined }, { kind: "pending", orgId: shop.orgId, cartId: cart.id, pending: "confirming", shopName: "Test shop", lines: undefined });
    // Paid at Stripe, order not yet made by the webhook.
    stripe.complete(sessionId, "paid");
    const pending = await closingState(t.db, fakeDeps(stripe), sessionId);
    assert.deepEqual({ ...pending, lines: undefined }, { kind: "pending", orgId: shop.orgId, cartId: cart.id, pending: "paid", shopName: "Test shop", lines: undefined });
    // The checkout's lines come along, so the waiting page may allow the products' images.
    assert.deepEqual((pending as { lines: { variantId: string }[] }).lines.map((l) => l.variantId), [shop.B.id]);
    // Delayed payment method still processing.
    stripe.sessions.get(sessionId)!.paymentStatus = "unpaid";
    assert.equal((await closingState(t.db, fakeDeps(stripe), sessionId) as { pending: string }).pending, "processing");
    // Stripe cannot be asked.
    stripe.failRetrieve = true;
    assert.equal((await closingState(t.db, fakeDeps(stripe), sessionId) as { pending: string }).pending, "unknown");
  });
});
