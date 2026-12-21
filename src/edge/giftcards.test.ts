// Gift card edge cases through the real app (storefront cart API, checkout route, Stripe webhook, governed refund) on a real Postgres.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { inventoryAdjustments, shops } from "../db/schema.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";
import { deliver, fakeDeps, FakeStripe, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";

let counter = 0;

describe("gift card edge cases", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let stripe: FakeStripe;
  let token = "";

  const call = async (query: string, variables: Record<string, unknown> = {}) => {
    const res = await app.request("/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token }, body: JSON.stringify({ query, variables }) },
      { incoming: { socket: { remoteAddress: "192.0.2.1" } } });
    const json = (await res.json()) as { data?: any; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  };
  const CART = `id cost { totalAmount { amount } } appliedGiftCards { lastCharacters amountUsed { amount } }`;
  const create = async (input: Record<string, unknown>) => (await call(`mutation($input: CartInput!) { cartCreate(input: $input) { cart { ${CART} } userErrors { code } } }`, { input })).cartCreate;
  const card = (minor: number, code: string) => withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, {
    initialMinor: minor, currency: "CAD", codeSha256: codeHash(code.replace(/[\s-]/g, "").toUpperCase()), lastCharacters: code.replace(/[\s-]/g, "").toUpperCase().slice(-4), expiresAt: null, note: null,
  }, "test", randomUUIDv7())).then((r) => r.card);
  const line = (variant: { gid: string }, quantity = 1) => ({ merchandiseId: variant.gid, quantity });
  const balance = async (id: string) => BigInt((await t.pool.query("select balance_minor::text as b from base.cm__gift_cards where id = $1", [id])).rows[0].b);
  const startCheckout = (cartId: string) => {
    const [, tokenPart, keyPart] = /Cart\/([\w-]+)\?key=([\w-]+)/.exec(cartId)!;
    return app.request(`/checkout/${tokenPart}?key=${keyPart}`);
  };

  before(async () => { t = await testDatabase("egc"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 5 });
    token = `storefront-token-for-edge-gift-tests-${++counter}`;
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), opsDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: token }, t.db));
  });

  test("two checkouts that start at the same moment on one card cannot hold more than the card has", async () => {
    const issued = await card(1000, "EDGE-RACE-CARD-0001");
    const carts = await Promise.all([1, 2].map(() => create({ lines: [line(shop.B)], giftCardCodes: ["EDGE-RACE-CARD-0001"] })));
    const answers = await Promise.all(carts.map((c) => startCheckout(c.cart.id)));
    assert.ok(answers.some((r) => [200, 303].includes(r.status)), "one of the two gets its checkout");
    assert.ok(answers.every((r) => [200, 303, 409].includes(r.status)), answers.map((r) => r.status).join());
    const held = (await t.pool.query("select coalesce(sum(gift_card_minor), 0)::text as held from base.cm__checkouts where org_id = $1 and status = 'open'", [shop.orgId])).rows[0].held;
    assert.ok(BigInt(held) <= 1000n, `held ${held} of a 1000 card`);
    assert.equal(await balance(issued.id), 1000n - BigInt(held), "what is held is off the card, and nothing more");
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("a card plus a 100 percent discount: the goods are free, the card pays the delivery, and the order is paid with no Stripe payment", async () => {
    const issued = await card(5000, "EDGE-FREE-CARD-0002");
    const { cart } = await create({ lines: [line(shop.B)], giftCardCodes: ["EDGE-FREE-CARD-0002"] });
    await call(`mutation($id: ID!, $codes: [String!]!) { cartDiscountCodesUpdate(cartId: $id, discountCodes: $codes) { userErrors { code } } }`, { id: cart.id, codes: ["FREE"] });
    const res = await startCheckout(cart.id);
    assert.ok([200, 303].includes(res.status), String(res.status));
    const session = stripe.last();
    const [checkout] = (await t.pool.query("select gift_card_minor::text as gift, total_minor::text as total from base.cm__checkouts where org_id = $1", [shop.orgId])).rows;
    const due = Number(checkout.total) - Number(checkout.gift);
    assert.equal(due, 0, JSON.stringify(checkout));
    const done = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: 0, paymentIntent: null, paymentStatus: "no_payment_required" }));
    assert.equal((await deliver(app, shop.orgId, done)).status, 200);
    const [order] = (await t.pool.query("select financial_status, hold_reason, total_minor::text as total, captured_minor::text as captured from base.cm__orders where org_id = $1", [shop.orgId])).rows;
    assert.deepEqual([order.financial_status, order.hold_reason, order.total, order.captured], ["paid", null, checkout.total, checkout.total]);
    assert.equal(await balance(issued.id), 5000n - BigInt(checkout.gift));
    assert.deepEqual(await checkInvariants(t.pool), []);
  });
});
