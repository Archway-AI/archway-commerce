// The checkout and thank-you pages report their funnel events to cm__events through POST /checkouts/collect, the beacon on the path the
// shop's domain already sends to the engine. The page's own Stripe session id names the checkout (and so the shop); the batch is the collector's
// (consent, validation, personal keys dropped, a repeated event_id written once). Match signals for the ad platforms are kept only with
// marketing consent and without Global Privacy Control. Real Postgres, fake Stripe; every value is made up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { checkoutBlocks, events, inventoryLevels, orders } from "../db/schema.ts";
import { parseBatch } from "../collect/validate.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { metaAdapter } from "../serverevents/adapters.ts";
import { dispatchServerEvents } from "../serverevents/dispatch.ts";
import type { ProviderRequest } from "../serverevents/port.ts";
import { purchaseEventId } from "../../packages/pixel/src/ids.ts";
import { analyticsCustomer } from "./analytics-data.ts";
import { EVENT_NAMES, buildEvent, collectBody } from "./assets/analytics.js";
import { CHECKOUT_STEPS } from "./collect.ts";
import { placementReceipt } from "./block-page.ts";
import { createShopApp } from "../server.ts";
import { requestShop } from "../shop/resolve.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

test("a client cannot write match signals itself: the collector drops context.match from every batch (POST /api/collect too)", () => {
  const batch = parseBatch({ consent: { analytics: true, marketing: true }, events: [{ event_id: "evt-match-1", name: "page_viewed", timestamp: new Date().toISOString(), clientId: "c1", context: { match: { ipAddress: "198.51.100.1" }, document: { title: "T" } }, data: {} }] }, new Date());
  assert.deepEqual(batch.events[0].event?.context, { document: { title: "T" } });
});

describe("POST /checkouts/collect", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  const trust = process.env.TRUST_PROXY;

  before(async () => {
    process.env.TRUST_PROXY = "true"; // the test's proxy reports the shopper's address in x-real-ip
    t = await testDatabase("pxcollect");
    shop = await seedShop(t.db);
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.variantId, shop.B.id)); // these tests place many orders
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });
  after(async () => {
    if (trust === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = trust;
    await t.drop();
  });

  const now = () => new Date().toISOString();
  const event = (name: string, id: string, extra: Record<string, unknown> = {}) => ({
    event_id: id, name, timestamp: now(), clientId: "cid-pixels1a-1", context: { document: { location: { href: "https://shop.example/checkouts/cn/tok" } } },
    data: { checkout: { token: "t", currencyCode: "USD", email: "shopper@example.test", totalPrice: { amount: 10, currencyCode: "USD" } } }, ...extra,
  });
  const post = (body: unknown, headers: Record<string, string> = {}) => app.request("/checkouts/collect", {
    method: "POST", headers: { "content-type": "text/plain;charset=UTF-8", "user-agent": "TestBrowser/1.0", "x-real-ip": "203.0.113.7", ...headers }, body: JSON.stringify(body),
  });
  const stored = (eventId: string) => t.db.select().from(events).where(and(eq(events.orgId, shop.orgId), eq(events.source, "browser"), eq(events.eventId, eventId)));
  const match = { fbp: "fb.1.1700000000000.1234567890", fbc: "fb.1.1700000000000.AbCdEf123", gclid: "Cj0KCQiA-test_gclid" };

  test("checkout block collection uses the saved assignment and deduplicates views despite multiple browser ids", async () => {
    const local = await seedShop(t.db);
    const { orgId } = local;
    const control = { id: "hold", order: 1, enabled: true, slot: "before_pay_button", type: "control_holdout", experiment: { experimentId: "badge", variantKey: "off" } };
    await t.db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [control,
      { id: "shipping", order: 2, enabled: true, slot: "before_pay_button", type: "callout_banner", tone: "info", title: "Dispatch", body: "Two business days." },
    ] });
    const c = await beginCheckout(app, local, stripe, [{ variant: local.B, quantity: 1 }]);
    const view = (id: string, blockId = "hold", name = "checkout_block_viewed") => event(name, id, {
      data: { checkout: { block: { blockId, variantKey: "incorrect" } } },
    });
    const batch = { sessionId: c.sessionId, consent: { analytics: true }, events: [view("first_view")] };
    assert.equal((await post({ ...batch, consent: { analytics: false } })).status, 403);
    assert.deepEqual(await (await post(batch)).json(), { accepted: 1, duplicates: 0, rejected: [] });
    assert.deepEqual(await (await post({ ...batch, events: [view("second_view")] })).json(), { accepted: 0, duplicates: 1, rejected: [] });
    const [saved] = await t.db.select().from(events).where(and(eq(events.orgId, orgId), eq(events.name, "checkout_block_viewed")));
    const { block } = (saved.data as { checkout: { block: Record<string, unknown> } }).checkout;
    assert.equal(block.variantKey, "off");
    assert.equal(block.experimentId, "badge");
    assert.equal(block.blockType, "control_holdout");
    assert.equal(block.currencyCode, "CAD");
    assert.equal(block.subtotal, 10);
    assert.notEqual(block.cartToken, c.cart.token);
    const interactions = await post({ ...batch, events: [
      view("control_click", "hold", "checkout_block_interacted"),
      view("banner_click", "shipping", "checkout_block_interacted"),
    ] });
    const result = await interactions.json() as { accepted: number; rejected: unknown[] };
    assert.equal(result.accepted, 1);
    assert.equal(result.rejected.length, 1);
    assert.ok(parseBatch(batch, new Date()).events[0].reason, "the general storefront collector stays closed to checkout-only events");
  });

  test("one collector uses each routed shop's consent default and placement signing key", async () => {
    const first = await seedShop(t.db);
    const second = await seedShop(t.db);
    const secret = "test-shop-one-placement-signing-key";
    const fallback = "test-shop-two-events-signing-key";
    const engine = await createShopApp(t.db, { env: {}, forShop(orgId, deps, ops) {
      deps.assumeConsent = orgId === first.orgId;
      deps.statusLinkSecret = orgId === first.orgId ? secret : undefined;
      ops.events = { allowInsecure: false, key: fallback, inline: false };
    } });
    for (const local of [first, second]) {
      const { orgId } = local;
      const { sessionId, checkout } = await beginCheckout(app, local, stripe, [{ variant: local.B, quantity: 1 }]);
      const provider = { id: "reviews", slot: "before_pay_button" as const, order: 1, enabled: true, source: "app",
        appId: crypto.randomUUID(), endpointUrl: "https://reviews.example/blocks", timeoutMs: 200 };
      await t.db.insert(checkoutBlocks).values({ orgId, version: 1, blocks: [provider] });
      const meta = { blockId: provider.id, blockType: "quote_card" as const, slot: provider.slot, sourceApp: provider.appId, cartToken: "t" };
      const submit = (signer: string, analytics?: boolean) => engine.request("/checkouts/collect", {
        method: "POST", body: JSON.stringify({
          sessionId, consent: { analytics }, placementReceipt: placementReceipt(meta, checkout.id, signer),
          events: [event("checkout_block_viewed", "review_view", { data: { checkout: { block: { blockId: provider.id } } } })],
        }),
      });
      const own = local === first ? secret : fallback;
      const wrong = await submit(local === first ? fallback : secret, true);
      assert.deepEqual(await wrong.json(), { accepted: 0, duplicates: 0, rejected: [{ index: 0, reason: "not a checkout placement" }] });
      if (local === second) assert.equal((await submit(own)).status, 403, "this shop requires explicit analytics consent");
      const accepted = await submit(own, local === first ? undefined : true);
      assert.deepEqual(await accepted.json(), { accepted: 1, duplicates: 0, rejected: [] });
      const [saved] = await t.db.select().from(events).where(and(eq(events.orgId, orgId), eq(events.name, "checkout_block_viewed")));
      const { block } = (saved.data as { checkout: { block: Record<string, unknown> } }).checkout;
      assert.equal(block.sourceApp, provider.appId);
    }
  });

  test("stores a consented funnel event against the checkout's shop, without the email, once", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const body = { sessionId: c.sessionId, consent: { analytics: true, marketing: false }, events: [event("checkout_started", "11111111-1111-4111-8111-000000000001")] };
    const res = await post(body);
    assert.equal(res.status, 202, await res.clone().text());
    assert.deepEqual(await res.json(), { accepted: 1, duplicates: 0, rejected: [] });
    const [row] = await stored("11111111-1111-4111-8111-000000000001");
    assert.equal(row.clientId, "cid-pixels1a-1");
    assert.ok(!JSON.stringify(row.data).includes("shopper@example.test"), "the collector drops personal keys");
    assert.equal((row.context as Record<string, unknown>).match, undefined, "no match signals without marketing consent");
    assert.deepEqual(await (await post(body)).json(), { accepted: 0, duplicates: 1, rejected: [] });
  });

  test("a crawler's beacon is dropped, not refused, and nothing is stored; a shopper's browser on the same checkout is kept (ANALYTICS-SESSIONS1)", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const body = (id: string) => ({ sessionId: c.sessionId, consent: { analytics: true }, events: [event("checkout_started", id)] });
    const bot = await post(body("22222222-2222-4222-8222-000000000001"), { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" });
    assert.equal(bot.status, 202);
    assert.deepEqual(await bot.json(), { accepted: 0, duplicates: 0, rejected: [], filtered: 1 });
    assert.equal((await stored("22222222-2222-4222-8222-000000000001")).length, 0);
    const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
    assert.deepEqual(await (await post(body("22222222-2222-4222-8222-000000000002"), { "user-agent": safari })).json(), { accepted: 1, duplicates: 0, rejected: [] });
    assert.equal((await stored("22222222-2222-4222-8222-000000000002")).length, 1);
  });

  test("refuses a batch without analytics consent, an unknown session and an event that is not a checkout step", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    assert.equal((await post({ sessionId: c.sessionId, consent: { analytics: false }, events: [event("checkout_started", "11111111-1111-4111-8111-000000000002")] })).status, 403);
    assert.equal((await post({ sessionId: "cs_test_nobody", consent: { analytics: true }, events: [event("checkout_started", "11111111-1111-4111-8111-000000000003")] })).status, 404);
    assert.equal((await post({ consent: { analytics: true }, events: [event("checkout_started", "11111111-1111-4111-8111-000000000004")] })).status, 404);
    const res = await post({ sessionId: c.sessionId, consent: { analytics: true }, events: [event("page_viewed", "11111111-1111-4111-8111-000000000005")] });
    assert.equal(res.status, 202);
    assert.deepEqual((await res.json() as { rejected: unknown[] }).rejected, [{ index: 0, reason: "not a checkout event" }]);
    assert.equal((await stored("11111111-1111-4111-8111-000000000005")).length, 0);
  });

  test("checkout_completed is stored under purchase_<order> only for this session's own order", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: "pi_pixels1a_1" })));
    const [order] = await t.db.select({ legacyId: orders.legacyId }).from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, c.checkout.id)));
    const own = `purchase_${order.legacyId}`;
    const res = await post({ sessionId: c.sessionId, consent: { analytics: true }, events: [event("checkout_completed", own), event("checkout_completed", "purchase_9999999999999")] });
    assert.deepEqual(await res.json(), { accepted: 1, duplicates: 0, rejected: [{ index: 1, reason: "not this checkout's order" }] });
    assert.equal((await stored(own)).length, 1);
  });

  test("all six funnel steps the pages send are stored, checkout_completed under purchase_<order>", async () => {
    assert.deepEqual([...CHECKOUT_STEPS], EVENT_NAMES.filter((name) => name !== "checkout_error"), "the server takes exactly the steps the tracker sends");
    const order = await paid();
    const steps = EVENT_NAMES.filter((name) => name !== "checkout_error" && !name.startsWith("checkout_block_")).map((name, i) => event(name, name === "checkout_completed" ? order.own : `11111111-1111-4111-8111-00000000002${i}`));
    const res = await post({ sessionId: order.sessionId, consent: { analytics: true }, events: steps });
    assert.deepEqual(await res.json(), { accepted: 6, duplicates: 0, rejected: [] });
    const rows = await t.db.select({ name: events.name, eventId: events.eventId }).from(events).where(and(eq(events.orgId, shop.orgId), eq(events.source, "browser"), eq(events.clientId, "cid-pixels1a-1")));
    for (const step of steps) assert.ok(rows.some((r) => r.name === step.name && r.eventId === step.event_id), `${step.name} stored`);
  });

  /** A paid order from a new checkout: its Stripe session id and its purchase event id. */
  let paidCount = 0;
  const paid = async (over: { email?: string } = {}) => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_pixels1a_match_${++paidCount}`, ...over })));
    const [order] = await t.db.select({ legacyId: orders.legacyId, customerId: orders.customerId }).from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, c.checkout.id)));
    return { sessionId: c.sessionId, own: purchaseEventId(order.legacyId), customerId: order.customerId };
  };
  const matchOf = async (eventId: string) => ((await stored(eventId))[0]?.context as Record<string, unknown> | undefined)?.match;

  test("keeps match signals (click cookies, user agent, address) on the purchase event only, with marketing consent and no Global Privacy Control", async () => {
    const yes = await paid();
    await post({ sessionId: yes.sessionId, consent: { analytics: true, marketing: true }, match, events: [event("checkout_started", "11111111-1111-4111-8111-000000000010"), event("checkout_completed", yes.own)] });
    assert.deepEqual(await matchOf(yes.own), { ...match, userAgent: "TestBrowser/1.0", ipAddress: "203.0.113.7" });
    assert.equal(await matchOf("11111111-1111-4111-8111-000000000010"), undefined, "only the purchase is reported to a platform, so only it keeps them");
    // GPC from the browser's header wins over the batch's marketing yes.
    const gpc = await paid();
    await post({ sessionId: gpc.sessionId, consent: { analytics: true, marketing: true }, match, events: [event("checkout_completed", gpc.own)] }, { "sec-gpc": "1" });
    assert.equal((await stored(gpc.own)).length, 1);
    assert.equal(await matchOf(gpc.own), undefined);
    // Marketing denied: nothing, though the page sent the cookies.
    const no = await paid();
    await post({ sessionId: no.sessionId, consent: { analytics: true, marketing: false }, match, events: [event("checkout_completed", no.own)] });
    assert.equal(await matchOf(no.own), undefined);
    // A value that is not a click id of its kind is not kept, and the page cannot set the address or the user agent itself.
    const forged = await paid();
    await post({ sessionId: forged.sessionId, consent: { analytics: true, marketing: true }, match: { fbp: "<script>", gclid: "x".repeat(600), ipAddress: "198.51.100.1", userAgent: "Forged" }, events: [event("checkout_completed", forged.own)] });
    assert.deepEqual(await matchOf(forged.own), { userAgent: "TestBrowser/1.0", ipAddress: "203.0.113.7" });
  });

  test("checkout_completed's order.customer says whether this is the customer's first order (analyticsCustomer)", async () => {
    const first = await paid(), second = await paid();
    assert.ok(first.customerId && first.customerId === second.customerId, "the fixture's checkouts are one customer's");
    const of = async (eventId: string) => {
      const [o] = await t.db.select({ orgId: orders.orgId, customerId: orders.customerId, legacyId: orders.legacyId }).from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.legacyId, BigInt(eventId.slice("purchase_".length)))));
      return o;
    };
    const ordersOfCustomer = await t.db.select({ legacyId: orders.legacyId }).from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.customerId, first.customerId!))).orderBy(orders.legacyId);
    const earliest = await of(purchaseEventId(ordersOfCustomer[0].legacyId));
    assert.equal((await analyticsCustomer(t.db, earliest))?.isFirstOrder, true);
    assert.equal((await analyticsCustomer(t.db, await of(second.own)))?.isFirstOrder, false);
    assert.equal(await analyticsCustomer(t.db, { ...earliest, customerId: null }), null, "a guest order names no customer");
  });

  test("the dispatcher reports the purchase to Meta with its match signals, and erasing the customer removes them", async () => {
    const order = await paid();
    assert.ok(order.customerId, "the order has a customer to erase");
    await post({ sessionId: order.sessionId, consent: { analytics: true, marketing: true }, match, events: [event("checkout_completed", order.own)] });
    const sent: ProviderRequest[] = [];
    const meta = metaAdapter({ pixelId: "100000000000001", accessToken: "meta-token-not-real" }, async (request) => { sent.push(request); return { status: 204 }; });
    await dispatchServerEvents(t.db, [meta], { orgId: shop.orgId });
    const reported = sent.map((r) => (r.body as { data: { event_id: string; user_data: Record<string, unknown> }[] }).data[0]).find((d) => d.event_id === order.own);
    assert.ok(reported, "the purchase was reported");
    assert.deepEqual(reported.user_data, { em: reported.user_data.em, external_id: ["cid-pixels1a-1"], fbp: match.fbp, fbc: match.fbc, client_ip_address: "203.0.113.7", client_user_agent: "TestBrowser/1.0" });
    await t.db.transaction((tx) => redactCustomer(tx, shop.orgId, order.customerId!, { by: "test", reason: null }, true, new Date()));
    assert.equal((await stored(order.own)).length, 0, "the erased customer's purchase event is gone");
    const left = await t.db.select({ id: events.id }).from(events).where(and(eq(events.orgId, shop.orgId), sql`${events.context} ? 'match'`));
    assert.deepEqual(left, [], "no event of that browser keeps match signals");
    const anywhere = (await t.db.select({ data: events.data, context: events.context }).from(events).where(eq(events.orgId, shop.orgId)))
      .filter((r) => /203\.0\.113\.7|fb\.1\.1700000000000|TestBrowser/.test(JSON.stringify(r)));
    assert.deepEqual(anywhere, [], "no event's data or context holds the address, the user agent or a click id");
  });

  test("text the shopper typed (line properties, checkout attributes) never reaches cm__events, so nothing of it outlives their erasure", async () => {
    const typed = "Lily Example";
    const order = await paid();
    const legacyId = order.own.slice("purchase_".length);
    const page = {
      token: "tok-lily", currencyCode: "USD", subtotalPrice: { amount: 10 }, totalTax: { amount: 0 }, totalPrice: { amount: 10 }, discountApplications: [],
      attributes: [{ key: "Gift note", value: `For ${typed}` }],
      lineItems: [{ id: "line-1", quantity: 1, title: "Name tee", properties: [{ key: "Child name", value: typed }], variant: { id: "4001", title: "Small", sku: null, price: { amount: 10 }, product: { id: "3001", title: "Name tee" } } }],
      order: { id: legacyId },
    };
    // The real page code builds the events and the beacon body, with marketing consent.
    const consent = { analytics: true, marketing: true };
    for (const [name, id] of [["checkout_started", "11111111-1111-4111-8111-000000000040"], ["checkout_completed", order.own]] as const) {
      const built = buildEvent(name, { checkout: page as never, marketing: true, clientId: "cid-lily", href: "https://shop.example/checkouts/cn/tok", id, now: new Date() });
      const body = collectBody(built, { sessionId: order.sessionId, consent, cookie: "" });
      assert.ok(!JSON.stringify(body).includes(typed), `${name}: the beacon carries no typed text`);
      assert.equal((await post(body)).status, 202);
    }
    // A request made by hand that carries them anyway: the server drops them too.
    const crafted = event("checkout_started", "11111111-1111-4111-8111-000000000041", { clientId: "cid-lily",
      data: { checkout: { token: "t", currencyCode: "USD", attributes: [{ key: "Gift note", value: typed }], lineItems: [{ title: "Name tee", properties: [{ key: "Child name", value: typed }] }] } } });
    assert.equal((await post({ sessionId: order.sessionId, consent, events: [crafted] })).status, 202);
    const leaks = async () => (await t.db.select({ data: events.data, context: events.context }).from(events).where(eq(events.orgId, shop.orgId))).filter((r) => JSON.stringify(r).includes(typed));
    assert.deepEqual(await leaks(), [], "nothing stored holds the typed text");
    await t.db.transaction((tx) => redactCustomer(tx, shop.orgId, order.customerId!, { by: "test", reason: null }, true, new Date()));
    assert.deepEqual(await leaks(), [], "nor after the erasure");
  });

  test("a checkout with no order yet has no purchase event: any purchase_ id is refused, the bare prefix too, and nothing keeps match signals", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const consent = { analytics: true, marketing: true };
    const res = await post({ sessionId: c.sessionId, consent, match, events: [event("checkout_completed", "purchase_"), event("checkout_completed", "purchase_1"), event("checkout_started", "11111111-1111-4111-8111-000000000050")] });
    assert.deepEqual(await res.json(), { accepted: 1, duplicates: 0, rejected: [{ index: 0, reason: "not this checkout's order" }, { index: 1, reason: "not this checkout's order" }] });
    assert.equal((await stored("purchase_")).length, 0);
    assert.equal(await matchOf("11111111-1111-4111-8111-000000000050"), undefined);
  });

  test("an order with no customer (paid with no email) keeps no match signals: no erasure could reach them", async () => {
    const guest = await paid({ email: "" });
    assert.equal(guest.customerId, null, "the fixture's order has no customer");
    await post({ sessionId: guest.sessionId, consent: { analytics: true, marketing: true }, match, events: [event("checkout_completed", guest.own)] });
    assert.equal((await stored(guest.own)).length, 1, "the event is still stored");
    assert.equal(await matchOf(guest.own), undefined);
  });

  test("the session selects the shop and the handler still receives the entire bounded beacon", async () => {
    const { sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const request = (body: object) => new Request("https://engine.example/checkouts/collect", { method: "POST", body: JSON.stringify(body) });
    const batch = { sessionId, extra: "x".repeat(10_000) };
    const req = request(batch);
    assert.deepEqual(await requestShop(t.db, req), { kind: "shop", orgId: shop.orgId });
    assert.deepEqual(await req.json(), batch);
    assert.deepEqual(await requestShop(t.db, request({})), { kind: "refused", status: 404 });
    assert.deepEqual(await requestShop(t.db, request({ sessionId, extra: "x".repeat(65_536) })), { kind: "refused", status: 413 });
  });
});
