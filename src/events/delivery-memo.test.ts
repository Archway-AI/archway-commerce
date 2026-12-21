// One delivery run reads an order once for all the deliveries that render it (render.ts `once`): an order's subscribers and its topics. Each
// subscription still gets its own body: its includeFields, its metafield namespaces, and the personal fields emptied when it may not read them.
// The bodies must be byte for byte the ones each delivery gets when it is rendered alone, and an order that changes between runs is read again.
// Two orders go in each run: what is kept for one order is never another's (the memo key names the order).
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUIDv7 } from "node:crypto";
import pg from "pg";
import { withTx } from "../db/client.ts";
import { fulfillments, outbox } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import { createSubscription, deliverWebhooks, subscriptionInput } from "./webhooks.ts";

const config = { key: "webhook-test-fixture", shopDomain: "configured.myshopify.com", allowInsecure: false };
const TOPICS = ["orders/create", "orders/paid", "orders/updated"];
const SUBSCRIBERS = [
  { url: "https://hooks.example.test/full", personal: true, input: {} },
  { url: "https://hooks.example.test/cut", personal: true, input: { includeFields: ["id", "email", "note", "total_price", "line_items.title"], metafieldNamespaces: ["custom"] } },
  { url: "https://hooks.example.test/no-pii", personal: false, input: {} },
  // Order payloads carry no metafields today (only products, collections and locations do), so this one's body is the full one: it pins that the
  // shared read does not depend on the namespaces.
  { url: "https://hooks.example.test/namespaced", personal: true, input: { metafieldNamespaces: ["custom", "other"] } },
];

test("an order's subscribers and topics read it once per run, and each gets the body it gets alone", async (t) => {
  const w = await orderWorld("events_memo");
  t.after(() => w.done());
  for (const topic of TOPICS) {
    for (const s of SUBSCRIBERS) {
      await withTx(w.db, (tx) => createSubscription(tx, w.shop.orgId, config, subscriptionInput({ topic, webhookSubscription: { callbackUrl: s.url, ...s.input } }, config), s.personal));
    }
  }
  const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { email: "memo.buyer@example.com" });
  await w.t.pool.query("update base.cm__orders set note = 'first note' where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
  const other = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "memo.other@example.com" });
  await w.t.pool.query("update base.cm__orders set note = 'other note' where org_id = $1 and id = $2", [w.shop.orgId, other.id]);
  const idOf = (body: string) => String(JSON.parse(body).id);

  /** Runs deliveries until none is due, `limit` at a time: the bodies by subscriber and topic, and every statement sent meanwhile. */
  const deliverAll = async (limit: number) => {
    const bodies = new Map<string, string>();
    const statements: string[] = [];
    const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;
    (pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }).query = function (this: unknown, ...a: unknown[]) {
      statements.push(typeof a[0] === "string" ? a[0] : (a[0] as { text?: string })?.text ?? "?");
      return original.apply(this, a);
    };
    let runs = 0;
    try {
      for (;;) {
        const result = await deliverWebhooks(w.db, config, { limit, fetch: async (url, init) => {
          bodies.set(`${String(url)} ${new Headers(init?.headers).get("x-shopify-topic")} ${idOf(String(init?.body))}`, String(init?.body));
          return new Response(null, { status: 204 });
        } });
        runs++;
        if (!result.claimed) break;
      }
    } finally {
      (pg.Client.prototype as unknown as { query: unknown }).query = original;
    }
    return { bodies, statements, runs };
  };
  const again = () => w.t.pool.query(`update base.cm__webhook_deliveries set delivered_at = null, attempts = 0, body = null, last_error = null, last_attempt_at = null,
    next_attempt_at = now() - interval '1 minute' where org_id = $1`, [w.shop.orgId]);
  // orderData's own reads: one statement each, per order it is built for.
  const fulfilmentReads = (statements: string[]) => statements.filter((s) => /^select .* from "base"\."cm__fulfillments" where/.test(s)).length;
  const selects = (statements: string[]) => statements.filter((s) => /^\s*select/i.test(s)).length;

  const shared = await deliverAll(25);
  const deliveries = shared.bodies.size;
  assert.ok(deliveries >= 12, `deliveries: ${[...shared.bodies.keys()].join(", ")}`);
  await again();
  const alone = await deliverAll(1);

  assert.deepEqual([...alone.bodies.keys()].sort(), [...shared.bodies.keys()].sort());
  for (const [key, body] of alone.bodies) assert.equal(shared.bodies.get(key), body, key);
  assert.equal(fulfilmentReads(shared.statements), 2, "each order is read once for every delivery of the run");
  assert.equal(fulfilmentReads(alone.statements), deliveries, "rendered alone, each delivery reads it");
  t.diagnostic(`${deliveries} deliveries of two orders: ${selects(shared.statements)} SELECTs in one run, ${selects(alone.statements)} rendered one by one`);
  assert.ok(selects(shared.statements) < selects(alone.statements) / 2);

  // Each order's deliveries carry that order's data, never the other's, for every subscriber.
  const mine = String(order.legacyId);
  const theirs = String(other.legacyId);
  const byOrder = new Map<string, Record<string, unknown>[]>();
  for (const body of shared.bodies.values()) byOrder.set(idOf(body), [...(byOrder.get(idOf(body)) ?? []), JSON.parse(body)]);
  assert.deepEqual([...byOrder.keys()].sort(), [mine, theirs].sort());
  assert.equal(byOrder.get(mine)!.length, byOrder.get(theirs)!.length);
  for (const [id, want] of [[mine, { email: "memo.buyer@example.com", note: "first note" }], [theirs, { email: "memo.other@example.com", note: "other note" }]] as const) {
    const totals = new Set(byOrder.get(id)!.map((b) => b.total_price));
    assert.equal(totals.size, 1, `${id}: one total across its deliveries`);
    for (const body of byOrder.get(id)!) if ("email" in body && body.email) assert.deepEqual([body.email, body.note], [want.email, want.note], id);
  }
  assert.notEqual(byOrder.get(mine)![0].total_price, byOrder.get(theirs)![0].total_price, "the two orders' totals differ");

  // What each subscription asked for, and no personal data where it may not read it.
  const of = (url: string) => [...shared.bodies].filter(([k]) => k.startsWith(`${url} `) && k.endsWith(` ${mine}`)).map(([, b]) => JSON.parse(b));
  for (const body of of(SUBSCRIBERS[0].url)) assert.equal(body.email, "memo.buyer@example.com");
  for (const body of of(SUBSCRIBERS[1].url)) {
    assert.deepEqual(Object.keys(body).sort(), ["email", "id", "line_items", "note", "total_price"]);
    assert.equal(body.email, "memo.buyer@example.com");
  }
  for (const body of of(SUBSCRIBERS[2].url)) {
    assert.ok(!/memo\.(buyer|other)@example\.com/.test(JSON.stringify(body)), "no personal data for a subscription that may not read it");
    assert.equal(typeof body.total_price, "string");
  }

  // The order changes between runs: the next run reads it again.
  await w.t.pool.query("update base.cm__orders set note = 'second note' where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
  await again();
  const changed = await deliverAll(25);
  assert.equal(changed.bodies.size, deliveries);
  const personal = (key: string) => !key.startsWith(`${SUBSCRIBERS[2].url} `);
  const ofMine = (key: string) => key.endsWith(` ${mine}`);
  for (const [key, body] of changed.bodies) if (personal(key)) assert.equal(JSON.parse(body).note, ofMine(key) ? "second note" : "other note", key);
  for (const [key, body] of shared.bodies) if (personal(key)) assert.equal(JSON.parse(body).note, ofMine(key) ? "first note" : "other note", key);
});

test("a run that renders two orders' fulfilments by order id keeps each order's own data", async (t) => {
  const w = await orderWorld("events_memo_uuid");
  t.after(() => w.done());
  for (const s of [SUBSCRIBERS[0], SUBSCRIBERS[3]]) {
    await withTx(w.db, (tx) => createSubscription(tx, w.shop.orgId, config, subscriptionInput({ topic: "fulfillments/create", webhookSubscription: { callbackUrl: s.url, ...s.input } }, config), s.personal));
  }
  const placed = [
    await w.place([{ variant: w.shop.B, quantity: 2 }], { email: "memo.buyer@example.com" }),
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "memo.other@example.com" }),
  ];
  // fulfillments/create renders through orderByUuid (the memo key `order:<id>`), which the orders/* topics never reach.
  for (const order of placed) {
    const fulfillmentId = randomUUIDv7();
    await w.t.db.insert(fulfillments).values({ orgId: w.shop.orgId, id: fulfillmentId, orderId: order.id, locationId: w.shop.locationId, status: "success" });
    await w.t.db.insert(outbox).values({ orgId: w.shop.orgId, id: randomUUIDv7(), topic: "fulfillments/create", payload: { id: String(order.legacyId), fulfillmentId } });
  }
  const bodies: Record<string, unknown>[] = [];
  for (;;) {
    const result = await deliverWebhooks(w.db, config, { limit: 25, fetch: async (url, init) => {
      if (new Headers(init?.headers).get("x-shopify-topic") === "fulfillments/create") bodies.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    } });
    if (!result.claimed) break;
  }
  const want = new Map(placed.map((o, i) => [Number(o.legacyId), ["memo.buyer@example.com", "memo.other@example.com"][i]]));
  assert.equal(bodies.length, 4, JSON.stringify(bodies.map((b) => b.order_id)));
  assert.deepEqual(bodies.map((b) => b.order_id).sort(), [...want.keys(), ...want.keys()].sort());
  for (const body of bodies) assert.equal(body.email, want.get(body.order_id as number), `fulfilment of order ${body.order_id}`);
});
