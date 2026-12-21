// The pixel package: Shopify's customer-events API shape, consent gating, batching, event ids and session handling, with an injected transport.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createPixel, createConsent, purchaseEventId, STANDARD_EVENTS } from "../packages/pixel/src/index.ts";
import type { KeyValueStore, PixelContext, WireBatch } from "../packages/pixel/src/index.ts";

const ctx: PixelContext = {
  document: { location: { href: "https://shop.example.com/products/a", pathname: "/products/a", search: "" }, referrer: "", title: "A" },
  navigator: { language: "en", userAgent: "test" },
};
const money = { amount: 10, currencyCode: "USD" };
const variant = { id: "v1", title: "A", price: money, product: { id: "p1", title: "A" } };

function rig(opts: { consent?: "unknown" | "granted" | "denied"; fail?: boolean; batchSize?: number; store?: KeyValueStore } = {}) {
  const sent: WireBatch[] = [];
  let t = Date.parse("2026-01-01T00:00:00Z");
  let n = 0;
  const pixel = createPixel({
    endpoint: "https://shop.example.com/api/collect", token: "tok", consent: createConsent(opts.consent ?? "unknown"), context: () => ctx, flushMs: 0, batchSize: opts.batchSize,
    transport: async (_u, body) => { if (opts.fail) return false; sent.push(JSON.parse(body)); return true; }, now: () => new Date(t), newId: () => `id-${++n}`, store: opts.store,
  });
  return { pixel, sent, advance: (ms: number) => { t += ms; } };
}

describe("pixel", () => {
  test("every one of Shopify's standard events is named", () => {
    assert.equal(STANDARD_EVENTS.length, 15);
    assert.ok(["page_viewed", "checkout_completed", "payment_info_submitted", "product_removed_from_cart", "alert_displayed", "ui_extension_errored"].every((e) => (STANDARD_EVENTS as readonly string[]).includes(e)));
  });

  test("subscribe receives Shopify-shaped events, by name, all_standard_events and all_events; unsubscribe stops it", () => {
    const { pixel } = rig();
    const seen: string[] = [];
    const off = pixel.analytics.subscribe("product_viewed", (e) => seen.push(`one:${e.name}`));
    pixel.analytics.subscribe("all_standard_events", (e) => seen.push(`std:${e.name}`));
    pixel.analytics.subscribe("all_events", (e) => seen.push(`all:${e.name}`));
    const event = pixel.analytics.publish("product_viewed", { productVariant: variant });
    assert.deepEqual(Object.keys(event).sort(), ["clientId", "context", "data", "id", "name", "timestamp"]);
    assert.equal(event.timestamp, "2026-01-01T00:00:00.000Z");
    pixel.analytics.publish("my_custom_event", { x: 1 });
    off();
    pixel.analytics.publish("product_viewed", { productVariant: variant });
    assert.deepEqual(seen, ["one:product_viewed", "std:product_viewed", "all:product_viewed", "all:my_custom_event", "std:product_viewed", "all:product_viewed"]);
  });

  test("a subscriber that throws does not stop the others or the send", async () => {
    const { pixel, sent } = rig({ consent: "granted" });
    pixel.analytics.subscribe("page_viewed", () => { throw new Error("boom"); });
    const got: string[] = [];
    pixel.analytics.subscribe("page_viewed", (e) => got.push(e.id));
    const original = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.once("uncaughtException", () => {});
    pixel.analytics.publish("page_viewed", {});
    await pixel.flush();
    for (const l of original) process.on("uncaughtException", l);
    assert.equal(got.length, 1);
    assert.equal(sent[0].events.length, 1);
  });

  test("nothing is sent before consent; granting sends what waited, in order, with the wire shape", async () => {
    const { pixel, sent } = rig();
    pixel.analytics.publish("page_viewed", {});
    pixel.analytics.publish("product_viewed", { productVariant: variant });
    await pixel.flush();
    assert.equal(sent.length, 0);
    assert.equal(pixel.pending, 2);
    pixel.consent.set(true);
    await pixel.flush();
    assert.equal(sent.length, 1);
    const [batch] = sent;
    assert.equal(batch.token, "tok");
    assert.deepEqual(batch.consent, { analytics: true, marketing: false });
    assert.deepEqual(batch.events.map((e) => e.name), ["page_viewed", "product_viewed"]);
    for (const e of batch.events) { assert.ok(e.event_id); assert.ok(e.sessionId); assert.equal(e.clientId, pixel.clientId); }
    assert.equal(pixel.pending, 0);
  });

  test("denied consent discards the queue and sends nothing, now or later; subscribers still hear events", async () => {
    const { pixel, sent } = rig();
    const heard: string[] = [];
    pixel.analytics.subscribe("all_events", (e) => heard.push(e.name));
    pixel.analytics.publish("page_viewed", {});
    pixel.consent.set(false);
    assert.equal(pixel.pending, 0);
    pixel.analytics.publish("cart_viewed", { cart: null });
    await pixel.flush();
    assert.equal(sent.length, 0);
    assert.deepEqual(heard, ["page_viewed", "cart_viewed"]);
    pixel.consent.set(true); // a later grant sends only what happens after it
    pixel.analytics.publish("page_viewed", {});
    await pixel.flush();
    assert.equal(sent.flatMap((b) => b.events).length, 1);
  });

  test("custom events are never collected", async () => {
    const { pixel, sent } = rig({ consent: "granted" });
    pixel.analytics.publish("my_custom_event", { email: "a@b.c" });
    await pixel.flush();
    assert.equal(sent.length, 0);
  });

  test("event ids are unique per event; checkout_completed takes its id from the order, so the server can share it", async () => {
    const { pixel, sent } = rig({ consent: "granted" });
    const a = pixel.analytics.publish("page_viewed", {});
    const b = pixel.analytics.publish("page_viewed", {});
    assert.notEqual(a.id, b.id);
    const done = pixel.analytics.publish("checkout_completed", { checkout: { currencyCode: "USD", subtotalPrice: money, totalPrice: money, lineItems: [], order: { id: "1042" } } });
    assert.equal(done.id, purchaseEventId("1042"));
    assert.equal(done.id, "purchase_1042");
    await pixel.flush();
    assert.ok(sent[0].events.some((e) => e.event_id === "purchase_1042"));
  });

  test("batches hold at most batchSize events; a failed send keeps them for the next flush", async () => {
    const ok = rig({ consent: "granted", batchSize: 2 });
    for (let i = 0; i < 5; i++) ok.pixel.analytics.publish("page_viewed", {});
    await ok.pixel.flush();
    assert.deepEqual(ok.sent.map((b) => b.events.length), [2, 2, 1]);

    const bad = rig({ consent: "granted", fail: true });
    bad.pixel.analytics.publish("page_viewed", {});
    await bad.pixel.flush();
    assert.equal(bad.pixel.pending, 1);
  });

  test("the queue is bounded: past maxQueue the oldest are dropped", () => {
    const pixel = createPixel({ endpoint: "x", maxQueue: 3, context: () => ctx, transport: async () => true });
    for (let i = 0; i < 10; i++) pixel.analytics.publish("page_viewed", {});
    assert.equal(pixel.pending, 3);
  });

  test("a session lasts until 30 quiet minutes; the client id and session are stored only after consent, and a returning visitor keeps them", async () => {
    const data = new Map<string, string>();
    const store: KeyValueStore = { get: (k) => data.get(k) ?? null, set: (k, v) => void data.set(k, v) };
    const first = rig({ store });
    first.pixel.analytics.publish("page_viewed", {});
    assert.equal(data.size, 0, "nothing is stored before consent");
    first.pixel.consent.set(true);
    assert.equal(data.size, 2);
    first.pixel.analytics.publish("page_viewed", {});
    first.advance(10 * 60_000);
    first.pixel.analytics.publish("page_viewed", {});
    first.advance(31 * 60_000);
    first.pixel.analytics.publish("page_viewed", {});
    await first.pixel.flush();
    const sessions = first.sent.flatMap((b) => b.events.map((e) => e.sessionId));
    assert.equal(new Set(sessions).size, 2);
    assert.equal(sessions[0], sessions[2]);
    assert.notEqual(sessions[2], sessions[3]);

    const back = rig({ store, consent: "granted" });
    assert.equal(back.pixel.clientId, first.pixel.clientId);
  });
});

describe("pixel URLs (M14)", () => {
  const dirty: PixelContext = {
    document: {
      location: { href: "https://shop.example.com/account/reset/42?token=SECRET&utm_source=news&gclid=G1&email=a%40b.co#access_token=ZZZ", pathname: "/account/reset/42", search: "?token=SECRET&utm_source=news&gclid=G1&email=a%40b.co", hash: "#access_token=ZZZ" },
      referrer: "https://mail.example.com/inbox/view?msg=77&fbclid=F1&utm_medium=email#frag", title: "T",
    },
    navigator: { language: "en", userAgent: "test" },
  };
  const send = async (marketing: boolean | undefined) => {
    const sent: WireBatch[] = [];
    const consent = createConsent("granted");
    if (marketing !== undefined) consent.setMarketing(marketing);
    const pixel = createPixel({ endpoint: "/api/collect", consent, context: () => dirty, flushMs: 0, transport: async (_u, body) => { sent.push(JSON.parse(body)); return true; } });
    pixel.analytics.publish("page_viewed", {});
    await pixel.flush();
    return sent[0];
  };

  test("the page address and the referrer leave without query secrets or fragments, keeping campaign parameters only", async () => {
    const batch = await send(undefined);
    const { document } = batch.events[0].context;
    assert.equal(document.location.href, "https://shop.example.com/account/reset/42?utm_source=news");
    assert.equal(document.location.search, "?utm_source=news");
    assert.equal(document.location.hash, "");
    assert.equal(document.referrer, "https://mail.example.com/inbox/view?utm_medium=email");
    const text = JSON.stringify(batch);
    for (const secret of ["SECRET", "ZZZ", "a%40b.co", "msg=77", "gclid", "fbclid"]) assert.equal(text.includes(secret), false, secret);
    assert.deepEqual(batch.consent, { analytics: true, marketing: false });
  });

  test("click ids travel only with marketing consent", async () => {
    const batch = await send(true);
    assert.deepEqual(batch.consent, { analytics: true, marketing: true });
    const { document } = batch.events[0].context;
    assert.equal(document.location.href, "https://shop.example.com/account/reset/42?utm_source=news&gclid=G1");
    assert.equal(document.referrer, "https://mail.example.com/inbox/view?fbclid=F1&utm_medium=email");
    assert.equal(JSON.stringify(batch).includes("SECRET"), false);
  });

  test("marketing consent cannot outlive or precede analytics consent", () => {
    const c = createConsent("unknown");
    c.setMarketing(true);
    assert.equal(c.marketing, false);
    c.set(true, true);
    assert.equal(c.marketing, true);
    c.set(false);
    assert.equal(c.marketing, false);
  });
});

test("a purchase event id needs an order id: an empty one is refused, never the bare purchase_ prefix", () => {
  assert.equal(purchaseEventId("1042"), "purchase_1042");
  assert.equal(purchaseEventId(1042n), "purchase_1042");
  assert.throws(() => purchaseEventId(""), RangeError);
});
