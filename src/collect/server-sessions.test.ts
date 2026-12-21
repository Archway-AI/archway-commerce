// Server-side sessions (ANALYTICS-SESSIONS1): a purchase the shopper's browser never reported (an ad blocker, no pixel) still counts as a session,
// through the server's own purchase event; a purchase the browser did report carries the browser's session id, so the two count once; a bot's
// rows count for nothing; and the customer's erasure removes the server rows and every session id that was theirs. Real Postgres, fake Stripe.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq, like, sql } from "drizzle-orm";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkouts, events, orders, outbox } from "../db/schema.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { sessionsOverTime } from "../reports/reports.ts";
import { serverEventRoutes } from "../serverevents/routes.ts";
import { segmentAdapter } from "../serverevents/adapters.ts";
import { dispatchServerEvents, serverSessionOf } from "../serverevents/dispatch.ts";
import type { ProviderRequest } from "../serverevents/port.ts";
import { purchaseEventId } from "../../packages/pixel/src/ids.ts";
import { countsSql, readMetrics, TRAFFIC_BASES } from "./metrics.ts";
import type { TrafficBasis } from "./metrics.ts";

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

type Db = Awaited<ReturnType<typeof testDatabase>>;
type Paid = { id: string; legacyId: bigint; checkoutId: string; customerId: string };
const DAY = 86_400_000;

/** Pays for a checkout through the Stripe webhook; nothing reaches cm__events until a pixel beacon or the dispatcher writes it. */
function payer(t: Db, shop: Shop) {
  const stripe = new FakeStripe();
  const app = testApp(t.db, fakeDeps(stripe));
  return async (email: string): Promise<Paid> => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], email);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email, paymentIntent: `pi_${randomUUIDv7().replaceAll("-", "")}` })));
    const [o] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, c.checkout.id)));
    assert.equal(o.financialStatus, "paid");
    assert.ok(o.customerId);
    return { id: o.id, legacyId: o.legacyId, checkoutId: c.checkout.id, customerId: o.customerId };
  };
}

const browserRow = (shop: Shop) => (eventId: string, name: string, sessionId: string, clientId: string, userAgent: string) =>
  ({ orgId: shop.orgId, id: randomUUIDv7(), eventId, name, source: "browser" as const, clientId, sessionId, occurredAt: new Date(), context: { navigator: { userAgent } }, data: {} });

/** Runs the server-event dispatcher (the payment webhook's follow-on) and returns how many events it sent. */
async function dispatch(t: Db, shop: Shop): Promise<number> {
  const segment = segmentAdapter({ writeKey: "k" }, async (_r: ProviderRequest) => ({ status: 200 }));
  return (await dispatchServerEvents(t.db, [segment], { orgId: shop.orgId })).sent;
}

const byName = async (t: Db, shop: Shop, basis?: TrafficBasis) =>
  Object.fromEntries((await readMetrics(t.db, shop.orgId, { from: new Date(Date.now() - DAY), to: new Date(Date.now() + DAY) }, { basis })).map((m) => [m.metric, m]));

test("a null-session purchase consumes one batch slot only once, even without adapters", async (ctx) => {
  const t = await testDatabase("srvbatch");
  ctx.after(() => t.drop());
  const shop = await seedShop(t.db);
  const { orgId } = shop;
  const paid = (id: string, daysAgo: number) => ({
    orgId, id: randomUUIDv7(), topic: "orders/paid", payload: { id }, createdAt: new Date(Date.now() - daysAgo * DAY),
  });
  await t.db.insert(outbox).values([
    paid("7001", 8),
    { ...paid("7002", 4), payload: { id: "7002", imported: true } },
    paid("7003", 3), // no checkout, so the server row has no session
  ]);
  const order = await payer(t, shop)("batch@example.test");
  const rows = () => t.db.select({ eventId: events.eventId, sessionId: events.sessionId }).from(events)
    .where(and(eq(events.orgId, orgId), eq(events.source, "server"))).orderBy(events.occurredAt);
  await dispatchServerEvents(t.db, [], { orgId, deadline: 0 });
  await dispatchServerEvents(t.db, [], { orgId: randomUUIDv7() });
  assert.deepEqual(await rows(), []);
  const batch = () => dispatchServerEvents(t.db, [], { orgId, limit: 1 });
  await batch();
  const first = { eventId: purchaseEventId("7003"), sessionId: null };
  assert.deepEqual(await rows(), [first]);
  await batch();
  assert.deepEqual(await rows(), [first, {
    eventId: purchaseEventId(order.legacyId), sessionId: await serverSessionOf(t.db, orgId, String(order.legacyId)),
  }]);
});

describe("server-side sessions without ad adapters", () => {
  let t: Db;
  let shop: Shop;
  let seen: Paid;
  let blocked: Paid;

  async function dispatchWithoutAdapters() {
    const routes = serverEventRoutes(t.db, () => [], "test-secret", shop.orgId);
    const res = await routes.request("/internal/serverevents/dispatch", { headers: { authorization: "Bearer test-secret" } });
    assert.deepEqual(await res.json(), { configured: 0, examined: 0, sent: 0, skipped: 0, failed: 0 });
  }

  before(async () => {
    t = await testDatabase("srvsess");
    shop = await seedShop(t.db, { stockA: 5, stockB: 5 });
    const pay = payer(t, shop);
    seen = await pay("seen-shopper@example.test");
    blocked = await pay("blocked-shopper@example.test");

    const browser = browserRow(shop);
    await t.db.insert(events).values([
      // The first shopper's pixel saw the storefront and the purchase.
      browser(`pv-seen-${randomUUIDv7()}`, "page_viewed", "s-browser-seen", "client-seen", CHROME),
      browser(purchaseEventId(seen.legacyId), "checkout_completed", "s-browser-seen", "client-seen", CHROME),
      // A crawler's rows that slipped in before the collector filtered them.
      browser(`pv-bot-${randomUUIDv7()}`, "page_viewed", "s-bot", "client-bot", GOOGLEBOT),
    ]);
    // The second shopper's browser blocked the pixel: nothing of theirs is in cm__events until the dispatcher runs.
    await dispatchWithoutAdapters();
  });
  after(async () => { await t.drop(); });

  const serverRow = async (legacyId: bigint) =>
    (await t.db.select().from(events).where(and(eq(events.orgId, shop.orgId), eq(events.source, "server"), eq(events.eventId, purchaseEventId(legacyId)))))[0];
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const reported = async () => (await sessionsOverTime(t.db, shop.orgId, { from: day(-1), to: day(1), interval: "day", timezone: "UTC" })).totals.sessions;
  const metric = async () => (await byName(t, shop))["site_traffic/sessions"].value;

  test("the server's purchase takes the browser's session id when the browser reported it, and a non-personal srv: id when it did not", async () => {
    assert.equal((await serverRow(seen.legacyId)).sessionId, "s-browser-seen");
    const srv = (await serverRow(blocked.legacyId)).sessionId;
    assert.match(srv ?? "", /^srv:[0-9a-f]{32}$/);
    assert.equal(srv, await serverSessionOf(t.db, shop.orgId, blocked.legacyId.toString()), "deterministic");
    for (const secret of [shop.orgId, blocked.checkoutId, blocked.id, blocked.customerId, "blocked-shopper", "example.test"]) assert.ok(!srv!.includes(secret), secret);
  });

  test("a second dispatch keeps exactly the original two server rows", async () => {
    const purchases = () => t.db.select({ id: events.id }).from(events)
      .where(and(eq(events.orgId, shop.orgId), eq(events.source, "server"))).orderBy(events.id);
    const original = await purchases();
    assert.equal(original.length, 2);
    await dispatchWithoutAdapters();
    assert.deepEqual(await purchases(), original);
  });

  test("sessions: the browser-blocked purchase counts once, the browser + server pair counts once, the bot not at all", async () => {
    assert.equal(await reported(), 2, "s-browser-seen and the blocked shopper's srv: session");
    assert.equal(await metric(), 2, "site_traffic/sessions agrees with the sessions report");
  });

  test("no session for an order no shopper's online checkout made: an agent's checkout, an unknown or malformed order id", async () => {
    await t.db.update(checkouts).set({ agentSource: "ucp" }).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, blocked.checkoutId)));
    try {
      assert.equal(await serverSessionOf(t.db, shop.orgId, blocked.legacyId.toString()), null);
    } finally {
      await t.db.update(checkouts).set({ agentSource: null }).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, blocked.checkoutId)));
    }
    assert.equal(await serverSessionOf(t.db, shop.orgId, "987654321"), null);
    assert.equal(await serverSessionOf(t.db, shop.orgId, "purchase_1; drop table x"), null);
    assert.equal(await serverSessionOf(t.db, shop.orgId, undefined), null);
  });

  test("conversion on either basis counts the purchases in sessions the browser saw, over the visitors the browser saw", async () => {
    for (const basis of TRAFFIC_BASES) {
      const c = (await byName(t, shop, basis))["site_traffic/conversion_rate"];
      // the seen shopper's server purchase sits in s-browser-seen and counts; the blocked shopper's srv: purchase has no visitor to divide by
      assert.deepEqual([c.numerator, c.denominator, c.value], [1, 1, 1], basis);
    }
  });

  test("erasure deletes the server's purchase rows and the session ids that were the customer's, and the sessions go with them", async () => {
    for (const p of [blocked, seen]) await t.db.transaction((tx) => redactCustomer(tx, shop.orgId, p.customerId, { by: "test", reason: null }, true, new Date()));
    await dispatchWithoutAdapters();
    assert.equal(await serverRow(blocked.legacyId), undefined);
    assert.equal(await serverRow(seen.legacyId), undefined);
    assert.equal((await t.db.select().from(events).where(and(eq(events.orgId, shop.orgId), like(events.sessionId, "srv:%")))).length, 0, "no srv: session id is left");
    const seenRows = await t.db.select().from(events).where(and(eq(events.orgId, shop.orgId), eq(events.sessionId, "s-browser-seen")));
    assert.equal(seenRows.length, 0, "the browser's other rows lose the session id");
    assert.equal(await reported(), 0);
    assert.equal(await metric(), 0);
  });
});

describe("server-side sessions: the payment webhook's dispatcher runs before the thank-you page's beacon arrives", () => {
  let t: Db;
  let shop: Shop;
  let paid: Paid;
  before(async () => {
    t = await testDatabase("srvrace");
    shop = await seedShop(t.db, { stockA: 5, stockB: 5 });
    paid = await payer(t, shop)("racing-shopper@example.test");
    assert.equal(await dispatch(t, shop), 1, "the dispatcher records the purchase before the browser has reported it");
    const server = (await t.db.select().from(events).where(and(eq(events.orgId, shop.orgId), eq(events.source, "server"), eq(events.eventId, purchaseEventId(paid.legacyId)))))[0];
    assert.match(server.sessionId ?? "", /^srv:/, "so it holds a srv: session id");
    const browser = browserRow(shop);
    await t.db.insert(events).values([
      browser(`pv-late-${randomUUIDv7()}`, "page_viewed", "s-late", "client-late", CHROME),
      browser(purchaseEventId(paid.legacyId), "checkout_completed", "s-late", "client-late", CHROME), // the late beacon, the server row's twin
      browser(`purchase_bot_${randomUUIDv7()}`, "checkout_completed", "s-bot", "client-bot", GOOGLEBOT), // a stored bot row
    ]);
  });
  after(async () => { await t.drop(); });

  test("one session, one purchase session-day, a conversion rate of at most one, and no bot checkout", async () => {
    const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
    assert.equal((await sessionsOverTime(t.db, shop.orgId, { from: day(-1), to: day(1), interval: "day", timezone: "UTC" })).totals.sessions, 1);
    for (const basis of TRAFFIC_BASES) {
      const m = await byName(t, shop, basis);
      assert.equal(m["site_traffic/sessions"].value, 1, "the srv: row has a browser twin, so only s-late counts");
      assert.equal(m["site_traffic/checkouts_completed"].value, 1, "the bot's checkout is left out");
      const c = m["site_traffic/conversion_rate"];
      assert.deepEqual([c.numerator, c.denominator], [1, 1], `${basis}: the purchase counts once, in s-late`);
      assert.ok(c.value! <= 1);
    }
  });
});

describe("server-side sessions: a shop with no pixel", () => {
  let t: Db;
  let shop: Shop;
  before(async () => {
    t = await testDatabase("srvnopx");
    shop = await seedShop(t.db, { stockA: 5, stockB: 5 });
    await payer(t, shop)("pixelless-shopper@example.test");
    assert.equal(await dispatch(t, shop), 1);
  });
  after(async () => { await t.drop(); });

  test("the server purchase is a session, but rates over what only the browser sees have no denominator rather than reading 0%", async () => {
    for (const basis of TRAFFIC_BASES) {
      const m = await byName(t, shop, basis);
      assert.equal(m["site_traffic/sessions"].value, 1);
      assert.deepEqual([m["site_traffic/add_to_cart_rate"].value, m["site_traffic/add_to_cart_rate"].state], [null, "zero-denominator"]);
      const c = m["site_traffic/conversion_rate"];
      assert.deepEqual([c.numerator, c.denominator, c.value, c.state], [0, 0, null, "zero-denominator"], basis);
    }
  });
});

describe("server-side sessions: purchase session-days at the edges", () => {
  let t: Db;
  let shop: Shop;
  const at = (iso: string) => new Date(iso);
  const row = (source: "browser" | "server", eventId: string, name: string, sessionId: string, clientId: string | null, occurredAt: Date) =>
    ({ orgId: shop.orgId, id: randomUUIDv7(), eventId, name, source, clientId, sessionId, occurredAt, context: { navigator: { userAgent: CHROME } }, data: {} });
  const metrics = async (from: string, to: string, basis: TrafficBasis) =>
    Object.fromEntries((await readMetrics(t.db, shop.orgId, { from: at(from), to: at(to) }, { basis })).map((m) => [m.metric, m]));

  before(async () => {
    t = await testDatabase("srvedge");
    shop = await seedShop(t.db, { stockA: 5, stockB: 5 });
    await t.db.insert(events).values([
      // UTC midnight: the payment webhook's dispatcher writes the purchase at 23:59:59Z with a srv: id; the thank-you page's beacon lands at 00:00:02Z.
      row("browser", "pv-midnight", "page_viewed", "s-midnight", "client-midnight", at("2026-03-01T23:58:00Z")),
      row("server", "purchase_9001", "purchase", "srv:00000000000000000000000000009001", null, at("2026-03-01T23:59:59Z")),
      row("browser", "purchase_9001", "checkout_completed", "s-midnight", "client-midnight", at("2026-03-02T00:00:02Z")),
      // The dispatcher already knew the browser session. A page view on the server's day must not make the purchase count twice.
      row("browser", "purchase_9003", "checkout_completed", "s-early", "client-early", at("2026-03-10T23:59:59Z")),
      row("server", "purchase_9003", "purchase", "s-early", "client-early", at("2026-03-11T00:00:02Z")),
      row("browser", "pv-early", "page_viewed", "s-early", "client-early", at("2026-03-11T00:00:03Z")),
      // A browser purchase and page view whose session id is empty: no session, so no purchase session-day.
      row("browser", "pv-empty", "page_viewed", "", "client-empty", at("2026-04-10T12:00:00Z")),
      row("browser", "purchase_9002", "checkout_completed", "", "client-empty", at("2026-04-10T12:01:00Z")),
    ]);
  });
  after(async () => { await t.drop(); });

  test("a server purchase at 23:59:59Z whose browser twin lands at 00:00:02Z is one purchase session-day, on the twin's day and session", async () => {
    for (const basis of TRAFFIC_BASES) {
      const purchases = async (from: string, to: string) =>
        (await metrics(from, to, basis))["site_traffic/conversion_rate"].numerator;
      const first = await purchases("2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z");
      const second = await purchases("2026-03-02T00:00:00Z", "2026-03-03T00:00:00Z");
      const both = await purchases("2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z");
      assert.deepEqual([first, second, both], [0, 1, 1], basis);
    }
  });

  test("a server purchase after midnight belongs to the previous day when its browser twin came first", async () => {
    const first = await metrics("2026-03-10T00:00:00Z", "2026-03-11T00:00:00Z", "purchase-session-days");
    const second = await metrics("2026-03-11T00:00:00Z", "2026-03-12T00:00:00Z", "purchase-session-days");
    assert.deepEqual([first["site_traffic/conversion_rate"].numerator, second["site_traffic/conversion_rate"].numerator], [1, 0]);
    assert.deepEqual([first["site_traffic/page_views"].value, second["site_traffic/page_views"].value], [0, 1]);
  });

  test("a browser purchase with an empty session id does not count, even beside another empty-session browser row", async () => {
    for (const basis of TRAFFIC_BASES) {
      const m = await metrics("2026-04-10T00:00:00Z", "2026-04-11T00:00:00Z", basis);
      assert.equal(m["site_traffic/sessions"].value, 0, basis);
      const c = m["site_traffic/conversion_rate"];
      assert.deepEqual([c.numerator, c.denominator], [0, 1], basis);
    }
  });

  test("the counts query joins purchases to their browser twins without a per-purchase scan of the browser rows", async () => {
    // a month of traffic, so the planner sees real row counts: 20,000 browser rows in 4,000 sessions and 2,000 purchases, each with a server twin
    await t.db.execute(sql`insert into base.cm__events (org_id, id, event_id, name, source, client_id, session_id, occurred_at)
      select ${shop.orgId}::uuid, gen_random_uuid(), 'bulk-' || g, case when g % 10 = 0 then 'checkout_completed' else 'page_viewed' end, 'browser',
        'c-' || (g % 3000), 's-' || (g % 4000), timestamptz '2026-06-01' + g * interval '2 minutes' from generate_series(1, 20000) g`);
    await t.db.execute(sql`insert into base.cm__events (org_id, id, event_id, name, source, session_id, occurred_at)
      select org_id, gen_random_uuid(), event_id, 'purchase', 'server', 'srv:' || event_id, occurred_at - interval '3 seconds'
      from base.cm__events where org_id = ${shop.orgId} and event_id like 'bulk-%' and name = 'checkout_completed'`);
    await t.db.execute(sql`analyze base.cm__events`);
    for (const basis of TRAFFIC_BASES) {
      const { rows } = await t.db.execute<{ "QUERY PLAN": string }>(sql`explain (analyze) ${countsSql(shop.orgId, { from: at("2026-01-01T00:00:00Z"), to: at("2027-01-01T00:00:00Z") }, basis)}`);
      const plan = rows.map((r) => r["QUERY PLAN"]).join("\n");
      // A hashed subplan runs once. A plain (SubPlan n) reruns per outer row.
      assert.doesNotMatch(plan, /(?<!hashed )SubPlan \d+\)/, `${basis}: no correlated subquery\n${plan}`);
      // Check the two joins that could rescan materialized browser rows for every purchase.
      assert.match(plan, /(?:Hash|Merge) Cond: \((?:\S+\.event_id = pr\.event_id|pr\.event_id = \S+\.event_id)\)/, `${basis}: hash or merge purchase twins\n${plan}`);
      assert.match(plan, /(?:Hash|Merge) Cond: .*\bsession_id\b.* = .*\bsession_id\b/, `${basis}: hash or merge browser sessions\n${plan}`);
      assert.doesNotMatch(plan, /Join Filter: .*\b(event_id|session_id)\b/, `${basis}: no join filter scan on event_id/session_id\n${plan}`);
    }
  });
});
