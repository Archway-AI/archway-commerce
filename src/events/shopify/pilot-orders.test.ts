import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orderMoney, parseMoneyToMinor } from "../../admin-graphql/gids.ts";
import { adminDepsFromEnv } from "../../admin/routes.ts";
import { cartGid } from "../../cart/cart.ts";
import { beginCheckout, fakeDeps, FakeStripe, seedShop, testDatabase } from "../../checkout/test-support.ts";
import { carts, checkouts, govRequests, orderDiscounts, orderEdits, orderLines, orders, outbox, refundLines, refundPlans, refunds, shopSecrets, shopSettingsRows, shops, webhookDeliveries, webhookSubscriptions } from "../../db/schema.ts";
import { withOrg } from "../../db/org-scope.ts";
import { emailDepsFromEnv } from "../../email/config.ts";
import { createKey } from "../../governance/keys.ts";
import { seedKey, testKey } from "../../governance/test-support.ts";
import { exponentsOf, parseRate, shopMoneyOf } from "../../markets/convert.ts";
import { setLogSink } from "../../ops/log.ts";
import { createApp, createShopApp, opsDepsFromEnv } from "../../server.ts";
import { sealSecret } from "../../shop/secrets.ts";
import { loadShopSettings } from "../../shop/settings.ts";
import { outboxDepsFromEnv } from "../../webhooks/outbox.ts";
import { deliverWebhooks } from "../webhooks.ts";
import { renderPayload } from "./render.ts";

const STOREFRONT = "pilot-fixture-storefront";
const OWNER = testKey("pilot-orders-owner");
const ORDER_TOPICS = ["orders/create", "orders/paid", "orders/updated", "orders/cancelled", "orders/fulfilled", "orders/partially_fulfilled"];

describe("pilot order payload", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Awaited<ReturnType<typeof seedShop>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let restoreLog: () => void;
  const stripe = new FakeStripe();
  const email = emailDepsFromEnv({ ARCHWAY_PUBLIC_URL: "http://pilot.test" });
  const ops = { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email, adminGraphql: { cost: { maximumAvailable: 20_000 } } };
  const at = new Date();

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("pilotorders");
    shop = await seedShop(t.db, { stockA: 10 });
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(STOREFRONT).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    app = await createApp(t.db, fakeDeps(stripe), ops);
  });

  after(async () => {
    restoreLog();
    await t?.drop();
  });

  async function saveOrder(orgId: string, number: number, input: Partial<typeof orders.$inferInsert> = {}) {
    const [order] = await t.db.insert(orders).values({
      orgId, id: randomUUIDv7(), number, legacyId: BigInt(number), placedAt: at,
      currency: "CAD", subtotalMinor: 0n, totalMinor: 0n, stripeAmountTotalMinor: 0n,
      financialStatus: "paid", stripeCheckoutSessionId: `pilot_${number}`, ...input,
    }).returning();
    return order;
  }

  async function render(order: typeof orders.$inferSelect, topic = "orders/create") {
    return await withOrg(order.orgId, () => renderPayload({ db: t.db, orgId: order.orgId, topic, shopDomain: "pilot.test", metafieldNamespaces: [], at },
      { id: String(order.legacyId) })) as Record<string, unknown>;
  }

  async function readCart(credentials: { token: string; key: string }) {
    const response = await app.request("/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": STOREFRONT },
      body: JSON.stringify({ query: "query($id: ID!) { cart(id: $id) { id } }", variables: { id: cartGid(credentials) } }),
    });
    assert.equal(response.status, 200);
    const result = await response.json() as { data: { cart: { id: string } | null }; errors?: unknown };
    assert.equal(result.errors, undefined);
    return result.data.cart;
  }

  test("all order topics share a public cart token that cannot open the cart or checkout", async () => {
    const first = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const order = await saveOrder(shop.orgId, 1001, { checkoutId: first.checkout.id });
    const { cart_token: token } = await render(order);
    assert.ok(typeof token === "string", "the order carries a public cart token");
    assert.ok(token !== first.cart.token && token !== first.cart.key, "the public token differs from both cart credentials");
    assert.match(token, /^[a-f0-9]{32}$/);

    for (const topic of ORDER_TOPICS) {
      const body = await render(order, topic);
      assert.equal(body.cart_token, token);
      assert.equal(body.checkout_token, null);
    }

    assert.ok(await readCart(first.cart), "the original credentials still open the test cart");
    const publicCart = { token, key: first.cart.key };
    assert.equal(await readCart(publicCart), null);
    const checkoutPath = (cart: typeof publicCart) => `/checkouts/cn/${cart.token}?key=${cart.key}`;
    assert.ok([200, 303].includes((await withOrg(shop.orgId, () => app.request(checkoutPath(first.cart)))).status));
    assert.equal((await withOrg(shop.orgId, () => app.request(checkoutPath(publicCart)))).status, 404);

    const second = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const other = await saveOrder(shop.orgId, 1002, { checkoutId: second.checkout.id });
    assert.notEqual((await render(other)).cart_token, token);

    const secondShop = await seedShop(t.db);
    await t.db.insert(carts).values({
      orgId: secondShop.orgId, id: first.cart.id, currency: "CAD", token: "other-fixture-cart", keySha256: "0".repeat(64),
    });
    const [checkout] = await t.db.insert(checkouts).values({
      orgId: secondShop.orgId, id: first.checkout.id, cartId: first.cart.id, cartVersion: 1,
      currency: "CAD", subtotalMinor: 0n, lines: [], expiresAt: first.checkout.expiresAt,
    }).returning();
    const sameCartId = await saveOrder(secondShop.orgId, 1001, { checkoutId: checkout.id });
    assert.notEqual((await render(sameCartId)).cart_token, token, "the same cart UUID under another shop gets a different public token");
    assert.equal((await render(await saveOrder(shop.orgId, 1003))).cart_token, null);

    const third = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const imported = await saveOrder(shop.orgId, 1004, { checkoutId: third.checkout.id, source: "shopify", sourceId: "9001" });
    for (const topic of ORDER_TOPICS) {
      assert.equal((await render(imported, topic)).cart_token, null, `an imported order sends no cart token on ${topic}`);
    }
    await seedKey(t.db, shop.orgId, OWNER);
    const response = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": OWNER },
      body: JSON.stringify({ query: "{ orders(first: 10) { nodes { legacyResourceId cartToken checkoutToken } } }" }),
    });
    const page = await response.json() as { errors?: unknown; data: { orders: { nodes: { legacyResourceId: string; cartToken: string | null; checkoutToken: string | null }[] } } };
    assert.equal(page.errors, undefined);
    const tokens = new Map(page.data.orders.nodes.map((o) => [o.legacyResourceId, [o.cartToken, o.checkoutToken]]));
    assert.deepEqual(tokens.get("1001"), [token, token]);
    const secondToken = (await render(other)).cart_token;
    assert.deepEqual(tokens.get("1002"), [secondToken, secondToken]);
    assert.deepEqual(tokens.get("1003"), [null, null], "no checkout");
    assert.deepEqual(tokens.get("1004"), [null, null], "imported order");
    const fourth = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const native = await saveOrder(shop.orgId, 1005, { checkoutId: fourth.checkout.id });
    assert.ok(typeof (await render(native)).cart_token === "string", "a native order from an identical checkout still carries its token");
  });

  test("order status links are opt-in, order-bound, revocable and absent from webhook storage and logs", async (test) => {
    const keyring = process.env.ARCHWAY_SECRETS_KEY;
    process.env.ARCHWAY_SECRETS_KEY = Buffer.alloc(32, 7).toString("base64");
    test.after(() => {
      if (keyring === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
      else process.env.ARCHWAY_SECRETS_KEY = keyring;
    });
    const logs: string[] = [];
    test.after(setLogSink((line) => logs.push(line)));
    const { orgId } = shop;
    await seedKey(t.db, orgId, OWNER);
    const owner = await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Fixture owner" });
    const agent = await createKey(t.db, { orgId, kind: "agent", display: "Fixture agent", onBehalfOf: owner.id });
    await t.db.insert(shopSettingsRows).values({ orgId, settings: { "urls.publicUrl": "http://pilot.test" } });
    const setSecret = async (name: string, value: string) => {
      const { keyId, ciphertext } = sealSecret(orgId, name, value, "fixture");
      await t.db.insert(shopSecrets).values({ orgId, name, keyId, ciphertext });
    };
    await setSecret("webhooks.signingKey", "pilot-webhook-fixture-signing-key");
    const deliveries = new Map<string, Record<string, unknown>>();
    let echo: boolean | string = false;
    const send: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      deliveries.set(path, body);
      return echo && path === "/protected"
        ? new Response(echo === true ? String(body.order_status_url) : echo, { status: 502 })
        : new Response(null, { status: 204 });
    };
    const cron = "pilot-cron-fixture";
    const scopedApp = await createShopApp(t.db, {
      env: { CRON_SECRET: cron },
      forShop: (_orgId, _checkout, ops) => { Object.assign(ops.events!, { fetch: send, inline: false }); },
    });
    const order = await saveOrder(orgId, 1010);
    const other = await saveOrder(orgId, 1011);
    const lookup = async (read: typeof order, key = OWNER) => {
      const res = await scopedApp.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": key },
        body: JSON.stringify({ query: "query($id: ID!) { order(id: $id) { id statusPageUrl } }", variables: { id: `gid://shopify/Order/${read.legacyId}` } }),
      });
      assert.equal(res.status, 200);
      const json = await res.json() as { data: { order: { statusPageUrl: string | null } }; errors?: unknown };
      assert.equal(json.errors, undefined);
      return json.data.order.statusPageUrl;
    };
    const admin = (path: string, method: string, body?: unknown) => scopedApp.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json", "idempotency-key": randomUUIDv7() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const protectedId = randomUUIDv7();
    for (const [id, legacyId, path, personalData, includeFields] of [
      [protectedId, 1n, "protected", true, ["order_status_url"]],
      [randomUUIDv7(), 2n, "redacted", false, ["order_status_url"]],
      [randomUUIDv7(), 3n, "excluded", true, ["id"]],
    ] as const) {
      await t.db.insert(webhookSubscriptions).values({
        orgId, id, legacyId, topic: "orders/create", callbackUrl: `https://receiver.test/${path}`, personalData, includeFields: [...includeFields],
      });
    }
    const enqueue = async (record: typeof order) => {
      const id = randomUUIDv7();
      await t.db.insert(outbox).values({ orgId, id, topic: "orders/create", payload: { id: String(record.legacyId) } });
      return id;
    };
    const collect = async (offset = 1000) => {
      deliveries.clear();
      const { events } = opsDepsFromEnv({}, t.db, await loadShopSettings(t.db, orgId));
      await deliverWebhooks(t.db, { ...events!, onlyOrgId: orgId }, { fetch: send, now: new Date(Date.now() + offset) });
    };

    await enqueue(other);
    await collect();
    assert.equal(deliveries.get("/protected")?.order_status_url, null);
    assert.equal(await lookup(other), null);
    await setSecret("customer.secret", "pilot-fixture-order-status-signing-key");
    const otherLink = await lookup(other);
    assert.ok(otherLink, "GraphQL offers a status link without the webhook opt-in");
    assert.equal(await lookup(other, agent.key), null);
    await enqueue(other);
    await collect();
    assert.equal(deliveries.get("/protected")?.order_status_url, null, "the key alone leaves webhooks off");

    const setting = (value: unknown) => admin("/settings", "PATCH", { webhooks: { includeOrderStatusUrl: value } });
    assert.equal((await setting("yes")).status, 400);
    assert.equal((await setting("true")).status, 200);
    const eventId = await enqueue(order);
    echo = true;
    deliveries.clear();
    assert.equal((await scopedApp.request("/internal/webhooks/deliver", { headers: { authorization: `Bearer ${cron}` } })).status, 200);
    const link = deliveries.get("/protected")?.order_status_url;
    assert.ok(typeof link === "string", "the opted-in webhook carries the link");
    assert.equal(deliveries.get("/redacted")?.order_status_url, null);
    assert.deepEqual(deliveries.get("/excluded"), { id: Number(order.legacyId) });
    const url = new URL(link);
    assert.equal(url.origin, "http://pilot.test");
    assert.equal(url.pathname, `/orders/status/${orgId}/${order.legacyId}`);
    assert.match(url.searchParams.get("exp") ?? "", /^\d+$/);
    assert.equal((await scopedApp.request(url.href)).status, 200);
    const sig = url.searchParams.get("sig")!;
    const tampered = new URL(url);
    tampered.searchParams.set("sig", `${sig}x`);
    assert.equal((await scopedApp.request(tampered.href)).status, 404);
    const wrong = new URL(otherLink);
    wrong.pathname = url.pathname;
    assert.equal((await scopedApp.request(wrong.href)).status, 404);

    assert.equal((await admin(`/orders/${order.id}/status-links/revoke`, "POST", {})).status, 200);
    assert.equal((await scopedApp.request(url.href)).status, 404);
    const fresh = await lookup(order);
    assert.ok(fresh && fresh !== link);
    assert.equal((await scopedApp.request(fresh)).status, 200);

    const [queued] = await t.db.select({ payload: outbox.payload }).from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.id, eventId)));
    assert.deepEqual(queued.payload, { id: String(order.legacyId) });
    const savedDeliveries = () => t.db.select({ body: webhookDeliveries.body, error: webhookDeliveries.lastError }).from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.orgId, orgId), eq(webhookDeliveries.outboxId, eventId)));
    const attempts = await savedDeliveries();
    assert.equal(attempts.length, 3);
    assert.ok(attempts.some((row) => row.error?.startsWith("HTTP 502")));
    assert.ok(attempts.every((row) => !JSON.stringify(row).includes(sig)), "neither a retry body nor an echoed error stores the signature");

    await t.db.update(webhookSubscriptions).set({ includeFields: ["id"] })
      .where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.legacyId, 1n)));
    echo = sig;
    await collect(65_000);
    assert.equal(deliveries.get("/protected")?.order_status_url, null, "a retry checks the current field selection before signing");
    assert.equal((await setting("false")).status, 200);
    await collect(310_000);
    assert.equal(deliveries.get("/protected")?.order_status_url, null, "an opted-out retry has no link");
    assert.ok((await savedDeliveries()).every((row) => !JSON.stringify(row).includes(sig)), "a receiver cannot store a remembered signature in a retry error");
    const notification = await admin(`/webhooks/${protectedId}/test`, "POST", {});
    assert.equal(notification.status, 200);
    const result = await notification.json() as { error: string };
    assert.ok(result.error === "HTTP 502", "test notifications retain the response code and omit the receiver's text");
    const [request] = await t.db.select({ outcome: govRequests.outcome }).from(govRequests)
      .where(and(eq(govRequests.orgId, orgId), eq(govRequests.action, "cm.webhook.send_test")));
    assert.ok(request.outcome);
    assert.ok(!JSON.stringify(request.outcome).includes(sig), "test notification outcomes do not store a remembered signature");
    assert.ok(logs.some((line) => line.includes("webhook.delivery")));
    assert.ok(logs.every((line) => !line.includes(sig)), "the receiver echoed the signature and the logs omit it");
  });

  test("market order money sets allocate the recorded shop subtotal to lines", async () => {
    const order = await saveOrder(shop.orgId, 1020, {
      currency: "JPY", subtotalMinor: 251n, discountMinor: 25n, shippingMinor: 15n, taxMinor: 5n, totalMinor: 246n,
      shippingMethod: { title: "Shipping" },
      shopCurrency: "CAD", exchangeRate: "200", shopSubtotalMinor: 126n, shopDiscountMinor: 13n,
      shopShippingMinor: 8n, shopTaxMinor: 3n, shopTotalMinor: 124n,
    });
    await t.db.insert(orderLines).values({
      orgId: shop.orgId, id: randomUUIDv7(), orderId: order.id, productTitle: "Book", variantTitle: "Default Title",
      quantity: 1, unitPriceMinor: 251n, discountMinor: 25n, taxMinor: 5n,
    });
    const body = await render(order);
    const pair = (shop: string, presentment: string) => ({
      shop_money: { amount: shop, currency_code: "CAD" },
      presentment_money: { amount: presentment, currency_code: "JPY" },
    });
    assert.equal(body.presentment_currency, "JPY");
    assert.deepEqual(body.total_price_set, pair("1.24", "246.00"));
    assert.deepEqual(body.current_total_price_set, pair("1.24", "246.00"));
    assert.deepEqual(body.subtotal_price_set, pair("1.13", "226.00"));
    assert.deepEqual(body.total_line_items_price_set, pair("1.26", "251.00"));
    assert.deepEqual(body.total_discounts_set, pair("0.13", "25.00"));
    assert.deepEqual(body.total_shipping_price_set, pair("0.08", "15.00"));
    assert.deepEqual(body.total_tax_set, pair("0.03", "5.00"));
    assert.deepEqual((body.shipping_lines as { price_set: unknown }[])[0].price_set, pair("0.08", "15.00"));
    const [line] = body.line_items as { price_set: unknown; total_discount_set: unknown; tax_lines: { price_set: unknown }[] }[];
    assert.deepEqual(line.price_set, pair("1.26", "251.00"));
    assert.deepEqual(line.total_discount_set, pair("0.13", "25.00"));
    assert.deepEqual(line.tax_lines[0].price_set, pair("0.03", "5.00"));
  });

  test("mixed quantities reconcile to the stored gross when whole unit prices fit", async () => {
    const order = await saveOrder(shop.orgId, 1021, {
      currency: "USD", subtotalMinor: 9n, totalMinor: 9n, shopCurrency: "CAD", exchangeRate: "0.9",
      shopSubtotalMinor: 10n, shopDiscountMinor: 0n, shopShippingMinor: 0n, shopTaxMinor: 0n, shopTotalMinor: 10n,
    });
    await t.db.insert(orderLines).values([
      { orgId: shop.orgId, id: randomUUIDv7(), orderId: order.id, productTitle: "Book", variantTitle: "Default Title", quantity: 2, unitPriceMinor: 3n },
      { orgId: shop.orgId, id: randomUUIDv7(), orderId: order.id, productTitle: "Poster", variantTitle: "Default Title", quantity: 3, unitPriceMinor: 1n },
    ]);
    const body = await render(order);
    const lines = body.line_items as { quantity: number; price_set: WebhookBag }[];
    const gross = lines.reduce((sum, { quantity, price_set: { shop_money: shop } }) => sum + BigInt(quantity) * parseMoneyToMinor(shop.amount, shop.currency_code)!, 0n);
    assert.equal(gross, 10n);
  });

  const markets = [
    { currency: "JPY", shopCurrency: "CAD", exchangeRate: "200" },
    { currency: "JPY", shopCurrency: "CAD", exchangeRate: "108.37" },
    { currency: "CAD", shopCurrency: "USD", exchangeRate: "1.36" },
    { currency: "EUR", shopCurrency: "CAD", exchangeRate: "0.68" },
  ];
  const usdMarket = { currency: "USD", shopCurrency: "CAD", exchangeRate: "0.73" };
  const refundMarkets = [...markets.filter(({ currency }) => currency !== "CAD"), usdMarket];
  const cases = [...markets, usdMarket].flatMap((market) => [
    { market, count: 1, edited: false, discounted: false },
    { market, count: 1, edited: false, discounted: true },
    { market, count: 3, edited: false, discounted: true },
    { market, count: 7, edited: false, discounted: true },
    { market, count: 7, edited: true, discounted: false },
    { market, count: 7, edited: true, discounted: true },
  ]);
  const orderFields = {
    total_price_set: "totalPriceSet", subtotal_price_set: "subtotalPriceSet", total_discounts_set: "totalDiscountsSet",
    current_total_discounts_set: "totalDiscountsSet", total_shipping_price_set: "totalShippingPriceSet", current_shipping_price_set: "totalShippingPriceSet",
    total_tax_set: "totalTaxSet", current_total_tax_set: "totalTaxSet", current_total_price_set: "currentTotalPriceSet",
  } as const;
  type AdminBag = Pick<ReturnType<ReturnType<typeof orderMoney>>, "shopMoney">;
  type WebhookMoney = { amount: string; currency_code: string };
  type WebhookBag = { shop_money: WebhookMoney; presentment_money: WebhookMoney };
  type WebhookLine = { price_set: WebhookBag; total_discount_set: WebhookBag; tax_lines: { price_set: WebhookBag }[]; discount_allocations: { amount_set: WebhookBag }[] };
  const shopMinor = ({ shopMoney }: AdminBag) => parseMoneyToMinor(shopMoney.amount, shopMoney.currencyCode)!;
  const assertShopMoney = ({ shop_money: actual }: WebhookBag, { shopMoney: expected }: AdminBag, field: string) => {
    assert.equal(actual.currency_code, expected.currencyCode, `${field} currency`);
    const expectedMinor = parseMoneyToMinor(expected.amount, expected.currencyCode);
    assert.notEqual(expectedMinor, null, `${field} Admin GraphQL amount`);
    assert.equal(parseMoneyToMinor(actual.amount, actual.currency_code), expectedMinor, field);
  };

  const roundShare = (amount: bigint, total: bigint, shopTotal: bigint) =>
    (2n * amount * shopTotal + total) / (2n * total);

  for (const [index, { market, count, edited, discounted }] of cases.entries()) {
    test(`market shop money matches Admin GraphQL for ${market.currency}/${market.shopCurrency} at ${market.exchangeRate}, ${count} lines${edited ? ", edited" : ""}${discounted ? ", discounted" : ""}`, async () => {
      const { orgId } = shop;
      await seedKey(t.db, orgId, OWNER);
      const lines = Array.from({ length: count }, (_, i) => ({
        orgId, id: randomUUIDv7(), productTitle: `Book ${i}`, variantTitle: "Default Title", quantity: 1,
        unitPriceMinor: BigInt(251 + 19 * i), discountMinor: discounted ? BigInt(25 + 2 * i) : 0n, taxMinor: BigInt(5 + i),
      }));
      const subtotal = lines.reduce((sum, line) => sum + line.unitPriceMinor, 0n);
      const discount = lines.reduce((sum, line) => sum + line.discountMinor, 0n);
      const tax = lines.reduce((sum, line) => sum + line.taxMinor, 0n);
      const shipping = 15n;
      const total = subtotal - discount + shipping + tax;
      const stored = shopMoneyOf({ subtotal, discount, tax, shipping }, parseRate(market.exchangeRate), exponentsOf(market.currency, market.shopCurrency));
      const order = await saveOrder(orgId, 1100 + index, {
        ...market, subtotalMinor: subtotal, discountMinor: discount, taxMinor: tax, shippingMinor: shipping, totalMinor: total,
        stripeAmountTotalMinor: total, shippingMethod: { title: "Shipping" },
        shopSubtotalMinor: stored.subtotal, shopDiscountMinor: stored.discount, shopTaxMinor: stored.tax,
        shopShippingMinor: stored.shipping, shopTotalMinor: stored.total,
      });
      const first = lines[0];
      await t.db.insert(orderLines).values(lines.map((line, i) => ({ ...line, orderId: order.id, editedQuantity: edited && i === 0 ? 2 : null })));
      if (edited) {
        await t.db.insert(orderEdits).values({
          orgId, id: randomUUIDv7(), orderId: order.id, actor: "fixture", priceDifferenceMinor: first.unitPriceMinor,
          changes: [{ op: "set_quantity", lineId: first.id, variantId: null, title: first.productTitle, fromQuantity: 1, toQuantity: 2, unitPriceMinor: String(first.unitPriceMinor) }],
        });
      }
      if (discounted) {
        await t.db.insert(orderDiscounts).values({ orgId, id: randomUUIDv7(), orderId: order.id, code: "BOOK", kind: "fixed_amount", amountMinor: discount });
      }

      const body = await render(order, edited ? "orders/updated" : "orders/create");
      const response = await app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": OWNER },
        body: JSON.stringify({ variables: { id: `gid://shopify/Order/${order.legacyId}` }, query: `
          fragment ShopMoney on MoneyBag { shopMoney { amount currencyCode } }
          query MarketOrder($id: ID!) { order(id: $id) {
            ${[...new Set(Object.values(orderFields)), "currentSubtotalPriceSet"].map((field) => `${field} { ...ShopMoney }`).join("\n")}
            lineItems(first: 10) { nodes { originalUnitPriceSet { ...ShopMoney } originalTotalSet { ...ShopMoney } totalDiscountSet { ...ShopMoney } } }
          } }
        ` }),
      });
      assert.equal(response.status, 200);
      type AdminOrder = Record<(typeof orderFields)[keyof typeof orderFields] | "currentSubtotalPriceSet", AdminBag> & {
        lineItems: { nodes: { originalUnitPriceSet: AdminBag; originalTotalSet: AdminBag; totalDiscountSet: AdminBag }[] };
      };
      const result = await response.json() as { data: { order: AdminOrder }; errors?: unknown };
      assert.equal(result.errors, undefined, JSON.stringify(result.errors));
      const admin = result.data.order;
      const webhookLines = body.line_items as WebhookLine[];
      assert.equal(webhookLines.length, count);
      assert.equal(admin.lineItems.nodes.length, count);
      assert.equal(admin.lineItems.nodes.reduce((sum, line) => sum + shopMinor(line.originalUnitPriceSet), 0n), stored.subtotal);
      let shopLineTax = 0n;
      for (const [i, line] of webhookLines.entries()) {
        const graphql = admin.lineItems.nodes[i];
        assertShopMoney(line.price_set, graphql.originalUnitPriceSet, `line ${i} price_set`);
        assert.equal(shopMinor(graphql.originalTotalSet), shopMinor(graphql.originalUnitPriceSet));
        assertShopMoney(line.total_discount_set, graphql.totalDiscountSet, `line ${i} total_discount_set`);
        assert.equal(line.discount_allocations.length, discounted ? 1 : 0);
        for (const allocation of line.discount_allocations) assertShopMoney(allocation.amount_set, graphql.totalDiscountSet, `line ${i} discount allocation`);
        assert.equal(line.tax_lines.length, 1);
        const tax = line.tax_lines[0].price_set;
        assert.equal(parseMoneyToMinor(tax.presentment_money.amount, tax.presentment_money.currency_code), lines[i].taxMinor);
        shopLineTax += parseMoneyToMinor(tax.shop_money.amount, tax.shop_money.currency_code)!;
      }
      const presentmentLineTax = lines.reduce((total, line) => total + line.taxMinor, 0n);
      assert.equal(shopLineTax, roundShare(presentmentLineTax, tax, stored.tax));
      for (const [rest, graphql] of Object.entries(orderFields)) assertShopMoney(body[rest] as WebhookBag, admin[graphql], rest);
      for (const field of ["price_set", "discounted_price_set", "current_discounted_price_set"]) {
        assertShopMoney((body.shipping_lines as Record<string, WebhookBag>[])[0][field], admin.totalShippingPriceSet, `shipping ${field}`);
      }
      assertShopMoney((body.tax_lines as { price_set: WebhookBag }[])[0].price_set, admin.totalTaxSet, "order tax line");
      assert.equal(parseMoneyToMinor((body.total_price_set as WebhookBag).shop_money.amount, market.shopCurrency), stored.total);
      const net = orderMoney(order)(subtotal - discount, stored.subtotal - stored.discount);
      assertShopMoney(body.subtotal_price_set as WebhookBag, net, "placed net subtotal");
      assertShopMoney(body.current_subtotal_price_set as WebhookBag, admin.currentSubtotalPriceSet, "current net subtotal");
      const currentNet = subtotal - discount + (edited ? first.unitPriceMinor : 0n);
      // An untaxed edit leaves the tax and shipping as stored: the current subtotal is the rest of the current total in shop money, so the parts add up
      // (money/shopify.ts shopCurrentParts). In these fixtures that is the current net at the rate, by hand: 2407 / 1.36 = 17.70, 2407 / 0.73 = 32.97.
      const expectedShopNet = edited ? roundShare(total + first.unitPriceMinor, total, stored.total) - stored.shipping - stored.tax : stored.subtotal - stored.discount;
      assert.equal(parseMoneyToMinor(admin.currentSubtotalPriceSet.shopMoney.amount, market.shopCurrency), expectedShopNet);
    });
  }

  const refundCases = ["partial", "full", "multiple lines", "shipping only", "capped", "split tender"] as const;
  for (const [marketIndex, market] of refundMarkets.entries()) {
    for (const [caseIndex, shape] of refundCases.entries()) {
      test(`refund line money matches Admin GraphQL for ${market.currency}/${market.shopCurrency} at ${market.exchangeRate}, ${shape}`, async () => {
        const { orgId } = shop;
        await seedKey(t.db, orgId, OWNER);
        const lines = [
          { id: randomUUIDv7(), quantity: 2, unitPriceMinor: 337n, discountMinor: 18n, taxMinor: 14n, productTitle: "Book" },
          ...(shape === "multiple lines" ? [
            { id: randomUUIDv7(), quantity: 2, unitPriceMinor: 416n, discountMinor: 24n, taxMinor: 18n, productTitle: "Cartridge" },
            { id: randomUUIDv7(), quantity: 2, unitPriceMinor: 495n, discountMinor: 30n, taxMinor: 22n, productTitle: "Poster" },
          ] : []),
        ];
        const shipping = 41n;
        const shippingTax = 3n;
        const subtotal = lines.reduce((sum, line) => sum + line.unitPriceMinor * BigInt(line.quantity), 0n);
        const discount = lines.reduce((sum, line) => sum + line.discountMinor, 0n);
        const tax = lines.reduce((sum, line) => sum + line.taxMinor, shippingTax);
        const total = subtotal - discount + shipping + tax;
        const stored = shopMoneyOf({ subtotal, discount, tax, shipping }, parseRate(market.exchangeRate), exponentsOf(market.currency, market.shopCurrency));
        const quantity = shape === "partial" ? 1 : 2;
        const parts = (shape === "shipping only" ? [] : lines).map((line) => ({
          orderLineId: line.id, quantity,
          subtotalMinor: (line.unitPriceMinor - line.discountMinor / 2n) * BigInt(quantity),
          taxMinor: line.taxMinor / 2n * BigInt(quantity),
        }));
        const refundShipping = shape === "partial" ? 0n : shipping;
        const refundShippingTax = shape === "partial" ? 0n : shippingTax;
        const refundTax = parts.reduce((sum, line) => sum + line.taxMinor, refundShippingTax);
        const statedRefund = parts.reduce((sum, line) => sum + line.subtotalMinor, refundShipping + refundTax);
        const refundAmount = shape === "capped" ? statedRefund - 3n : statedRefund;
        const order = await saveOrder(orgId, 3105 + marketIndex * refundCases.length + caseIndex, {
          ...market, subtotalMinor: subtotal, discountMinor: discount, shippingMinor: shipping, shippingTaxMinor: shippingTax, taxMinor: tax,
          totalMinor: total, stripeAmountTotalMinor: total, capturedMinor: total, refundedMinor: refundAmount,
          financialStatus: refundAmount === total ? "refunded" : "partially_refunded", shippingMethod: { title: "Ground" },
          shopSubtotalMinor: stored.subtotal, shopDiscountMinor: stored.discount, shopShippingMinor: stored.shipping,
          shopTaxMinor: stored.tax, shopTotalMinor: stored.total,
        });
        await t.db.insert(orderLines).values(lines.map((line) => ({ ...line, orgId, orderId: order.id, variantTitle: "Default Title" })));
        const secondLeg = shape === "split tender" ? refundAmount / 3n : 0n;
        const [refund] = await t.db.insert(refunds).values({
          orgId, orderId: order.id, id: randomUUIDv7(), status: "succeeded", amountMinor: refundAmount - secondLeg, shippingMinor: refundShipping, taxMinor: refundTax,
        }).returning();
        if (secondLeg) {
          const secondId = randomUUIDv7();
          await t.db.insert(refunds).values({ orgId, orderId: order.id, id: secondId, amountMinor: secondLeg, status: "succeeded" });
          await t.db.insert(refundPlans).values({ orgId, orderId: order.id, requestId: refund.id, committedMinor: refundAmount,
            stripeMinor: refundAmount, result: { allocation: [{ refundId: secondId }] } });
        }
        if (parts.length) await t.db.insert(refundLines).values(parts.map((part) => ({
          ...part, orgId, orderId: order.id, refundId: refund.id, amountMinor: part.subtotalMinor,
        })));

        const webhook = await withOrg(orgId, () => renderPayload({
          db: t.db, orgId, topic: "refunds/create", shopDomain: "pilot.test", metafieldNamespaces: [], at,
        }, { id: String(order.legacyId), refundId: refund.id })) as {
          admin_graphql_api_id: string;
          refund_line_items: { line_item: { admin_graphql_api_id: string }; subtotal_set: WebhookBag; total_tax_set: WebhookBag }[];
          order_adjustments: { kind: string; amount_set: WebhookBag; tax_amount_set: WebhookBag }[];
        };
        const response = await app.request("/admin/api/2026-10/graphql.json", {
          method: "POST",
          headers: { "content-type": "application/json", "x-shopify-access-token": OWNER },
          body: JSON.stringify({ variables: { id: `gid://shopify/Order/${order.legacyId}`, refund: webhook.admin_graphql_api_id }, query: `
            fragment Bag on MoneyBag { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
            fragment Parts on Refund {
              totalRefundedSet { ...Bag }
              refundShippingLines(first: 1) { nodes { subtotalAmountSet { ...Bag } taxAmountSet { ...Bag } } }
              orderAdjustments(first: 1) { nodes { amountSet { ...Bag } taxAmountSet { ...Bag } } }
              refundLineItems(first: 3) { nodes { subtotalSet { ...Bag } totalTaxSet { ...Bag } lineItem { id } } }
            }
            query RefundLines($id: ID!, $refund: ID!) {
              order(id: $id) { refunds(first: 3) { ...Parts } }
              node(id: $refund) { ...Parts }
            }
          ` }),
        });
        assert.equal(response.status, 200);
        type MoneyBag = ReturnType<ReturnType<typeof orderMoney>>;
        type RefundLine = { lineItem: { id: string }; subtotalSet: MoneyBag; totalTaxSet: MoneyBag };
        type Refund = { totalRefundedSet: MoneyBag; refundLineItems: { nodes: RefundLine[] };
          refundShippingLines: { nodes: { subtotalAmountSet: MoneyBag; taxAmountSet: MoneyBag }[] };
          orderAdjustments: { nodes: { amountSet: MoneyBag; taxAmountSet: MoneyBag }[] } };
        const result = await response.json() as {
          data: { order: { refunds: Refund[] }; node: Refund }; errors?: unknown;
        };
        assert.equal(result.errors, undefined, JSON.stringify(result.errors));
        assert.equal(result.data.order.refunds.length, 1);
        const adminRefund = result.data.order.refunds[0];
        assert.deepEqual(result.data.node, adminRefund);
        const adminLines = adminRefund.refundLineItems.nodes;
        assert.equal(adminLines.length, parts.length);
        assert.equal(webhook.refund_line_items.length, parts.length);
        assert.deepEqual(webhook.order_adjustments.map(({ kind }) => kind), [
          ...(refundShipping ? ["shipping_refund"] : []), ...(shape === "capped" ? ["refund_discrepancy"] : []),
        ]);
        for (const { orderLineId, subtotalMinor, taxMinor } of parts) {
          const id = `gid://shopify/LineItem/${orderLineId}`;
          const admin = adminLines.find((line) => line.lineItem.id === id);
          const hook = webhook.refund_line_items.find((line) => line.line_item.admin_graphql_api_id === id);
          assert.ok(admin && hook, "both responses contain the stored line");
          assert.equal(parseMoneyToMinor(admin.subtotalSet.presentmentMoney.amount, market.currency), subtotalMinor);
          assert.equal(parseMoneyToMinor(admin.totalTaxSet.presentmentMoney.amount, market.currency), taxMinor);
          assertShopMoney(hook.subtotal_set, admin.subtotalSet, "refund subtotal");
          assertShopMoney(hook.total_tax_set, admin.totalTaxSet, "refund tax");
        }
        const [adminShipping] = adminRefund.refundShippingLines.nodes;
        if (refundShipping) {
          const [hook] = webhook.order_adjustments;
          assert.equal(parseMoneyToMinor(hook.amount_set.shop_money.amount, market.shopCurrency), -shopMinor(adminShipping.subtotalAmountSet));
          assert.equal(parseMoneyToMinor(hook.tax_amount_set.shop_money.amount, market.shopCurrency), -shopMinor(adminShipping.taxAmountSet));
        } else assert.equal(adminShipping, undefined);
        const [adminAdjustment] = adminRefund.orderAdjustments.nodes;
        if (shape === "capped") {
          const hook = webhook.order_adjustments.find((entry) => entry.kind === "refund_discrepancy")!;
          assertShopMoney(hook.amount_set, adminAdjustment.amountSet, "refund discrepancy");
          assertShopMoney(hook.tax_amount_set, adminAdjustment.taxAmountSet, "refund discrepancy tax");
          assert.equal(parseMoneyToMinor(adminAdjustment.amountSet.presentmentMoney.amount, market.currency), 3n);
        } else assert.equal(adminAdjustment, undefined);
        const shippingShop = adminShipping ? shopMinor(adminShipping.subtotalAmountSet) : 0n;
        const shippingTaxShop = adminShipping ? shopMinor(adminShipping.taxAmountSet) : 0n;
        const subtotalShop = adminLines.reduce((sum, line) => sum + shopMinor(line.subtotalSet), shippingShop) - (adminAdjustment ? shopMinor(adminAdjustment.amountSet) : 0n);
        const taxShop = adminLines.reduce((sum, line) => sum + shopMinor(line.totalTaxSet), shippingTaxShop) - (adminAdjustment ? shopMinor(adminAdjustment.taxAmountSet) : 0n);
        assert.equal(subtotalShop + taxShop, shopMinor(adminRefund.totalRefundedSet));
        assert.equal(shopMinor(adminRefund.totalRefundedSet), roundShare(refundAmount, total, stored.total));
        if (shape === "full" || shape === "split tender") assert.equal(taxShop, stored.tax);
      });
    }
  }
});
