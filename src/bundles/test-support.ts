// Fixtures for the lane-B tests (bundles, inventory operations, reports): a shop, the real admin routes behind a token, the real checkout and Stripe
// webhook routes on a fake Stripe, and the Storefront GraphQL route. Not imported by production code.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import { beginCheckout, chargeObject, deliver, fakeDeps, FakeStripe, STRIPE_CREATED, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import { inventoryAdjustments, inventoryLevels, locations, shops } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

export const TOKEN = testKey("lane-b-admin-token-for-tests");

export type World = Awaited<ReturnType<typeof world>>;

/** A database of its own with a shop (CAD, one warehouse), and every route the lane's tests drive. */
export async function world(tag: string) {
  const t = await testDatabase(tag);
  const shop = await seedShop(t.db, { stockA: 5 });
  await seedKey(t.db, shop.orgId, TOKEN);
  const stripe = new FakeStripe();
  const checkout = testApp(t.db, fakeDeps(stripe));
  const admin = new Hono();
  admin.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
  admin.route("/", adminRoutes(t.db, {}));
  const storefrontToken = `storefront-token-for-lane-b-${tag}`;
  await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(storefrontToken).digest("hex") }).where(eq(shops.orgId, shop.orgId));
  const storefront = await createApp(t.db, fakeDeps(stripe));

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await admin.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const apiRaw = async (method: string, path: string) => {
    const res = await admin.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}` },
    });
    return { status: res.status, contentType: res.headers.get("content-type"), disposition: res.headers.get("content-disposition"), text: await res.text() };
  };
  /** The same call, as another key (an agent's, say) instead of the shared admin token. */
  const asKey = async (key: string, method: string, path: string, body?: unknown) => {
    const res = await admin.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const gql = async (query: string, variables: Record<string, unknown> = {}) => {
    const res = await storefront.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": storefrontToken }, body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json()) as { data?: any; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  };
  /** Makes a product with one variant per option value (or one default variant), each stocked at the shop's warehouse. Returns the ids. */
  const product = async (title: string, handle: string, opts: { priceMinor: number; sizes?: Record<string, number>; stock?: number }) => {
    const made = await api("POST", "/products", { title, handle });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const out: { productId: string; version: number; variants: { id: string; legacyId: number; gid: string; size?: string }[]; optionId?: string } = { productId: made.body.id, version: made.body.version, variants: [] };
    const sizes = opts.sizes ? Object.entries(opts.sizes) : [[undefined, opts.stock ?? 0] as const];
    for (const [size, stock] of sizes) {
      const v = await api("POST", `/products/${made.body.id}/variants`, { priceMinor: opts.priceMinor, ...(size ? { options: [{ name: "Size", value: size }] } : {}) });
      assert.equal(v.status, 201, JSON.stringify(v.body));
      const s = await api("PUT", `/variants/${v.body.id}/stock`, { onHand: stock, reason: "received", expectedVersion: v.body.version });
      assert.equal(s.status, 200, JSON.stringify(s.body));
      out.variants.push({ id: v.body.id, legacyId: v.body.legacyId, gid: `gid://shopify/ProductVariant/${v.body.legacyId}`, size });
    }
    if (opts.sizes) {
      const { rows } = await t.pool.query("select id from base.cm__product_options where org_id = $1 and product_id = $2", [shop.orgId, made.body.id]);
      out.optionId = rows[0].id;
    }
    return out;
  };
  const level = async (variantId: string, locationId: string = shop.locationId) => {
    const [l] = await t.db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, shop.orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locationId)));
    return l;
  };
  /** A second warehouse. */
  const secondLocation = async (name = "Annex") => {
    const id = randomUUIDv7();
    await t.db.insert(locations).values({ orgId: shop.orgId, id, name });
    return id;
  };
  const outbox = async (topic: string) => (await t.pool.query("select payload from base.cm__outbox where org_id = $1 and topic = $2 order by created_at, id", [shop.orgId, topic])).rows.map((r) => r.payload);
  /** A cart (through the Storefront API, so bundle lines are the ones a storefront sees) taken through checkout and paid by the fake Stripe. */
  const buy = async (lines: { gid: string; quantity: number }[], email = "buyer@example.com", discountCodes: string[] = []) => {
    const made = await gql(`mutation($input: CartInput!) { cartCreate(input: $input) { cart { id checkoutUrl } userErrors { message code } } }`, {
      input: { lines: lines.map((l) => ({ merchandiseId: l.gid, quantity: l.quantity })), buyerIdentity: { email }, discountCodes },
    });
    assert.deepEqual(made.cartCreate.userErrors, []);
    const url = new URL(made.cartCreate.cart.checkoutUrl);
    const cart = { token: url.pathname.split("/").pop()!, key: url.searchParams.get("key")! };
    const res = await checkout.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.ok(res.status === 200 || res.status === 303, `checkout did not start: ${res.status}`);
    const { rows } = await t.pool.query("select * from base.cm__checkouts where org_id = $1 order by created_at desc limit 1", [shop.orgId]);
    const c = rows[0];
    return { cart, email, checkoutId: c.id as string, sessionId: c.stripe_session_id as string, totalMinor: Number(c.total_minor) };
  };
  let payments = 0;
  /** The shopper pays: a signed checkout.session.completed event, with a payment intent of its own. Returns the intent's id. */
  const pay = async (b: Awaited<ReturnType<typeof buy>>) => {
    const paymentIntent = `pi_lane_b_${tag}_${++payments}`;
    const res = await deliver(checkout, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: b.checkoutId, orgId: shop.orgId, sessionId: b.sessionId, amountTotal: b.totalMinor, paymentIntent, email: b.email })));
    assert.equal(res.status, 200, await res.text());
    return paymentIntent;
  };
  /** Stripe reports a refund of `amount` on the payment (a signed charge.refunded event, the way the order's refund is recorded). */
  const refund = async (paymentIntent: string, amount: number) => {
    const charge = `ch_${paymentIntent}`;
    await t.pool.query("update base.cm__orders set stripe_charge_id = $3 where org_id = $1 and stripe_payment_intent_id = $2", [shop.orgId, paymentIntent, charge]);
    const refunds = [{ id: `re_${paymentIntent}`, amount, created: STRIPE_CREATED + 100 }];
    stripe.refundsByCharge.set(charge, refunds);
    const res = await deliver(checkout, shop.orgId, stripeEvent("charge.refunded", chargeObject({ id: charge, paymentIntent, amountRefunded: amount, orgId: shop.orgId, refunds })));
    assert.equal(res.status, 200, await res.text());
  };
  return { t, shop, stripe, checkout, api, apiRaw, asKey, gql, product, level, secondLocation, outbox, buy, pay, refund, beginCheckout: (lines: Parameters<typeof beginCheckout>[3]) => beginCheckout(checkout, shop, stripe, lines) };
}
