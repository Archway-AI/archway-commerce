// Server-side events: the four stub adapters' request shapes (contract tests, no network), and the dispatcher fed by a real paid order's outbox row.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import { events, orders, outbox, serverEventDeliveries } from "../db/schema.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { purchaseEventId, refundEventId } from "../../packages/pixel/src/ids.ts";
import { adaptersFromEnv, ga4Adapter, metaAdapter, segmentAdapter, tiktokAdapter } from "./adapters.ts";
import { dispatchServerEvents, eventOf } from "./dispatch.ts";
import { hashEmail } from "./port.ts";
import type { ProviderRequest, ServerEvent, ServerEventsAdapter } from "./port.ts";

const purchase: ServerEvent = {
  eventId: purchaseEventId("1042"), name: "purchase", occurredAt: new Date("2026-03-01T12:00:00Z"), orderId: "1042", orderNumber: "#1042", currency: "USD", amountMinor: 12345,
  emailHash: hashEmail(" Shopper@Example.com "), clientId: "client-1",
};
const refund: ServerEvent = { ...purchase, eventId: refundEventId("1042", "re_1"), name: "refund", amountMinor: 500 };
const fulfillment: ServerEvent = { ...purchase, eventId: "fulfillment_9", name: "fulfillment", trackingNumber: "TRACK1" };
const anyAdapter = (): ServerEventsAdapter[] => [
  ga4Adapter({ measurementId: "G-TEST", apiSecret: "s3cret" }), metaAdapter({ pixelId: "123", accessToken: "tok" }), tiktokAdapter({ pixelCode: "PIX", accessToken: "tok" }), segmentAdapter({ writeKey: "wk" }),
];

describe("adapter contracts", () => {
  test("every adapter carries the event_id of the browser's event, so the platform can drop the duplicate", () => {
    const wants: Record<string, (r: ProviderRequest) => unknown> = {
      ga4: (r) => (r.body as any).events[0].params.event_id, meta: (r) => (r.body as any).data[0].event_id, tiktok: (r) => (r.body as any).data[0].event_id, segment: (r) => (r.body as any).messageId,
    };
    for (const a of anyAdapter()) assert.equal(wants[a.provider](a.build(purchase)!), "purchase_1042", a.provider);
  });

  test("GA4: Measurement Protocol shape, value in major units, transaction_id as the dedupe key", () => {
    const r = ga4Adapter({ measurementId: "G-TEST", apiSecret: "s3cret" }).build(purchase)!;
    assert.match(r.url, /^https:\/\/www\.google-analytics\.com\/mp\/collect\?measurement_id=G-TEST&api_secret=s3cret$/);
    assert.deepEqual(r.body, { client_id: "client-1", timestamp_micros: Date.parse("2026-03-01T12:00:00Z") * 1000, events: [{ name: "purchase", params: { event_id: "purchase_1042", transaction_id: "1042", currency: "USD", value: 123.45 } }] });
    assert.equal(ga4Adapter({ measurementId: "G", apiSecret: "s" }).build({ ...purchase, clientId: undefined })!.body && (ga4Adapter({ measurementId: "G", apiSecret: "s" }).build({ ...purchase, clientId: undefined })!.body as any).client_id, "server.1042");
    assert.equal((r.body as any).events[0].name, "purchase");
    assert.equal((ga4Adapter({ measurementId: "G", apiSecret: "s" }).build(refund)!.body as any).events[0].name, "refund");
    assert.equal(ga4Adapter({ measurementId: "G", apiSecret: "s" }).build(fulfillment), null);
  });

  test("Meta: Conversions API shape, hashed email only, Purchase standard and Refund custom", () => {
    const r = metaAdapter({ pixelId: "123", accessToken: "tok" }).build(purchase)!;
    assert.equal(r.url, "https://graph.facebook.com/v21.0/123/events");
    const d = (r.body as any).data[0];
    assert.deepEqual([d.event_name, d.event_time, d.action_source, d.custom_data.value, d.custom_data.currency], ["Purchase", 1772366400, "website", 123.45, "USD"]);
    assert.deepEqual(d.user_data.em, [hashEmail("shopper@example.com")]);
    assert.ok(!JSON.stringify(r.body).includes("shopper@example.com"), "no raw email");
    assert.equal((metaAdapter({ pixelId: "1", accessToken: "t" }).build(refund)!.body as any).data[0].event_name, "Refund");
  });

  test("TikTok: only a purchase is sent (CompletePayment); a refund and a fulfillment are skipped", () => {
    const a = tiktokAdapter({ pixelCode: "PIX", accessToken: "tok" });
    const d = (a.build(purchase)!.body as any);
    assert.equal(d.event_source_id, "PIX");
    assert.equal(d.data[0].event, "CompletePayment");
    assert.equal(a.build(refund), null);
    assert.equal(a.build(fulfillment), null);
  });

  test("Segment: track call with Order Completed / Refunded / Fulfilled, messageId, anonymousId when the browser is known, write key in basic auth", () => {
    const a = segmentAdapter({ writeKey: "wk" });
    const r = a.build(purchase)!;
    assert.equal(r.url, "https://api.segment.io/v1/track");
    assert.equal(r.headers.authorization, `Basic ${Buffer.from("wk:").toString("base64")}`);
    assert.deepEqual([(r.body as any).event, (r.body as any).anonymousId, (r.body as any).properties.total], ["Order Completed", "client-1", 123.45]);
    assert.equal((a.build(refund)!.body as any).event, "Order Refunded");
    assert.equal((a.build(fulfillment)!.body as any).event, "Order Fulfilled");
    assert.equal((a.build({ ...purchase, clientId: undefined })!.body as any).userId, purchase.emailHash);
  });

  test("send: 2xx is ok, 429 and 5xx are retryable, 4xx is not, a thrown transport is retryable, and nothing is sent without a transport", async () => {
    const status = (n: number) => ga4Adapter({ measurementId: "G", apiSecret: "s" }, async () => ({ status: n }));
    assert.deepEqual(await status(204).send(purchase), { ok: true });
    assert.deepEqual(await status(503).send(purchase), { ok: false, error: "HTTP 503", retryable: true });
    assert.deepEqual(await status(429).send(purchase), { ok: false, error: "HTTP 429", retryable: true });
    assert.deepEqual(await status(400).send(purchase), { ok: false, error: "HTTP 400", retryable: false });
    const boom = ga4Adapter({ measurementId: "G", apiSecret: "s" }, async () => { throw new Error("socket"); });
    assert.equal(((await boom.send(purchase)) as { retryable: boolean }).retryable, true);
    assert.equal(await tiktokAdapter({ pixelCode: "P", accessToken: "t" }).send(refund), "skipped");
    assert.deepEqual(await ga4Adapter({ measurementId: "G", apiSecret: "s" }).send(purchase), { ok: true });
  });

  test("the environment turns a platform on only when it has all its credentials", () => {
    assert.deepEqual(adaptersFromEnv({}).map((a) => a.provider), []);
    assert.deepEqual(adaptersFromEnv({ GA4_MEASUREMENT_ID: "G", META_PIXEL_ID: "1", META_CAPI_TOKEN: "t", SEGMENT_WRITE_KEY: "k" }).map((a) => a.provider), ["meta", "segment"]);
  });
});

describe("dispatcher", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Awaited<ReturnType<typeof seedShop>>;
  let paid: { legacyId: bigint; email: string | null };
  before(async () => {
    t = await testDatabase("sev");
    shop = await seedShop(t.db, { stockA: 3 });
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe));
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) })));
    const [o] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.equal(o.financialStatus, "paid");
    paid = { legacyId: o.legacyId, email: o.email ?? null };
  });
  after(async () => { await t.drop(); });

  const recorder = (provider: ServerEventsAdapter["provider"], status = 204) => {
    const sent: ProviderRequest[] = [];
    const base = { ga4: ga4Adapter, meta: metaAdapter, tiktok: tiktokAdapter, segment: segmentAdapter }[provider] as (cfg: any, t: any) => ServerEventsAdapter;
    const adapter = base({ measurementId: "G", apiSecret: "s", pixelId: "1", pixelCode: "P", accessToken: "t", writeKey: "k" }, async (r: ProviderRequest) => { sent.push(r); return { status }; });
    return { adapter, sent };
  };
  const deliveries = () => t.db.select().from(serverEventDeliveries).where(eq(serverEventDeliveries.orgId, shop.orgId));

  test("a paid order's orders/paid row becomes one purchase per platform, with the browser's event_id and client id; a rerun sends nothing", async () => {
    const eventId = purchaseEventId(paid.legacyId);
    // The browser reported the same order.
    await t.db.insert(events).values({ orgId: shop.orgId, id: randomUUIDv7(), eventId, name: "checkout_completed", source: "browser", clientId: "browser-client", sessionId: "s1", occurredAt: new Date() });
    const ga4 = recorder("ga4"), segment = recorder("segment"), tiktok = recorder("tiktok");
    const first = await dispatchServerEvents(t.db, [ga4.adapter, segment.adapter, tiktok.adapter]);
    assert.equal(first.sent, 3);
    assert.equal(ga4.sent.length, 1);
    assert.equal((ga4.sent[0].body as any).events[0].params.event_id, eventId);
    assert.equal((ga4.sent[0].body as any).client_id, "browser-client");
    assert.equal((segment.sent[0].body as any).messageId, eventId);
    assert.ok(!JSON.stringify([ga4.sent, segment.sent, tiktok.sent]).includes(paid.email ?? "\u0000none"), "no raw email leaves");
    const again = await dispatchServerEvents(t.db, [ga4.adapter, segment.adapter, tiktok.adapter]);
    assert.equal(again.sent, 0);
    assert.equal(ga4.sent.length, 1);
    const server = await t.db.select().from(events).where(and(eq(events.orgId, shop.orgId), eq(events.source, "server")));
    assert.deepEqual(server.map((e) => [e.name, e.eventId]), [["purchase", eventId]], "recorded once however many platforms");
    assert.equal((await deliveries()).filter((d) => d.status === "sent").length, 3);
  });

  test("a refund is sent where the platform has a refund and skipped where it has none", async () => {
    await t.db.insert(outbox).values({ orgId: shop.orgId, id: randomUUIDv7(), topic: "refunds/create", payload: { id: paid.legacyId.toString(), number: 1001, currency: "CAD", amountMinor: "500", refundedMinor: "500", stripeRefundId: "re_77" } });
    const meta = recorder("meta"), tiktok = recorder("tiktok");
    const r = await dispatchServerEvents(t.db, [meta.adapter, tiktok.adapter]);
    assert.equal(meta.sent.length, 2, "meta also gets the purchase it has not been told yet; and the refund");
    assert.ok(meta.sent.some((x) => (x.body as any).data[0].event_id === refundEventId(paid.legacyId, "re_77")));
    assert.ok(r.skipped >= 1, "tiktok skips the refund");
    assert.equal((await deliveries()).some((d) => d.provider === "tiktok" && d.status === "skipped"), true);
  });

  test("a fulfilment's row (the payload src/fulfillment/service.ts writes) becomes a fulfillment event for its order", async () => {
    const payload = { id: 77, fulfillmentId: randomUUIDv7(), order_id: 1001, order_number: 1001, name: "#1001.1", status: "success", tracking_number: "TRK1", line_items: [] };
    const event = await eventOf(t.db, { orgId: shop.orgId, id: randomUUIDv7(), topic: "fulfillments/create", payload, createdAt: new Date() });
    assert.deepEqual(event && [event.eventId, event.name, event.orderId, event.orderNumber, event.trackingNumber], ["fulfillment_77", "fulfillment", "1001", "1001", "TRK1"]);
  });

  test("orders/create is not a purchase: only the row queued when the order is paid is", async () => {
    await t.db.insert(outbox).values({ orgId: shop.orgId, id: randomUUIDv7(), topic: "orders/create", payload: { id: "999999", number: 9, email: "x@y.z", currency: "CAD", totalMinor: "100" } });
    const seg = recorder("segment");
    await dispatchServerEvents(t.db, [seg.adapter]);
    assert.equal(seg.sent.some((x) => (x.body as any).messageId === purchaseEventId(999999)), false);
  });

  test("a failing platform is retried up to the attempt limit, a refusal that retrying cannot fix is not, and the others are unaffected", async () => {
    await t.db.insert(outbox).values({ orgId: shop.orgId, id: randomUUIDv7(), topic: "orders/paid", payload: { id: "5001", number: 5, email: "a@b.c", currency: "CAD", totalMinor: "2500" } });
    const flaky = recorder("ga4", 503), refused = recorder("segment", 400), fine = recorder("meta");
    // Back to back, a failed send is not tried again before its wait is over; an hour apart it is.
    for (let i = 0; i < 3; i++) await dispatchServerEvents(t.db, [flaky.adapter, refused.adapter, fine.adapter]);
    assert.equal(flaky.sent.filter((x) => (x.body as any).events?.[0]?.params?.event_id === purchaseEventId("5001")).length, 1, "no retry inside the wait");
    for (let i = 1; i <= 7; i++) await dispatchServerEvents(t.db, [flaky.adapter, refused.adapter, fine.adapter], { now: new Date(Date.now() + i * 3_600_000) });
    const eventId = purchaseEventId("5001");
    const mine = (await deliveries()).filter((d) => d.eventId === eventId);
    assert.deepEqual(mine.map((d) => [d.provider, d.status, d.attempts]).sort(), [["ga4", "failed", 5], ["meta", "sent", 1], ["segment", "failed", 5]]);
    assert.equal(flaky.sent.filter((x) => (x.body as any).events?.[0]?.params?.event_id === eventId).length, 5, "ga4 stopped at five attempts");
    assert.equal(refused.sent.filter((x) => (x.body as any).messageId === eventId).length, 1, "a 400 is tried once");
  });

  test("the scheduler's route needs the cron secret and sends what is due to the configured platforms", async () => {
    const { serverEventRoutes } = await import("./routes.ts");
    const secret = "cron-secret-for-the-route-test-0123456789";
    const meta = recorder("meta");
    await t.db.insert(outbox).values({ orgId: shop.orgId, id: randomUUIDv7(), topic: "orders/paid", payload: { id: "6001", number: 6, email: "r@b.c", currency: "CAD", totalMinor: "900" } });
    const routes = serverEventRoutes(t.db, () => [meta.adapter], secret);
    assert.equal((await routes.request("/internal/serverevents/dispatch", { method: "POST" })).status, 401);
    const res = await routes.request("/internal/serverevents/dispatch", { method: "POST", headers: { authorization: `Bearer ${secret}` } });
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, number>;
    assert.equal(body.configured, 1);
    assert.ok(body.sent >= 1 && body.failed === 0, JSON.stringify(body));
    assert.ok(meta.sent.some((x) => (x.body as any).data?.[0]?.event_id === purchaseEventId("6001")));
    const none = serverEventRoutes(t.db, () => [], secret);
    assert.deepEqual(await (await none.request("/internal/serverevents/dispatch", { headers: { authorization: `Bearer ${secret}` } })).json(), { configured: 0, examined: 0, sent: 0, skipped: 0, failed: 0 });
  });

  test("refund events queued after customer erasure are suppressed, whether the row names its refund or its Stripe refund", async () => {
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.legacyId, paid.legacyId)));
    assert.ok(order.customerId);
    const customerId = order.customerId;
    await t.db.transaction((tx) => redactCustomer(tx, shop.orgId, customerId, { by: "test", reason: null }, true, new Date()));
    const payload = { amountMinor: "500", currency: "CAD" };
    await t.db.insert(outbox).values([
      { orgId: shop.orgId, id: "01900000-0000-7000-8000-000000090001", topic: "refunds/create", payload: { ...payload, id: paid.legacyId.toString(), refundId: "01900000-0000-7000-8000-0000000a0001" } },
      { orgId: shop.orgId, id: randomUUIDv7(), topic: "refunds/create", payload: { ...payload, id: paid.legacyId.toString(), stripeRefundId: "re_erased_legacy" } },
    ]);
    const meta = recorder("meta");
    await dispatchServerEvents(t.db, [meta.adapter], { orgId: shop.orgId });
    const hidden = [refundEventId(paid.legacyId, "01900000-0000-7000-8000-000000090001"), refundEventId(paid.legacyId, "re_erased_legacy")];
    assert.ok(!meta.sent.some((x) => hidden.includes((x.body as any).data[0].event_id)));
    const recorded = await t.db.select().from(events).where(and(eq(events.orgId, shop.orgId), eq(events.name, "refund")));
    assert.ok(!recorded.some((x) => hidden.includes(x.eventId)));
  });
});
