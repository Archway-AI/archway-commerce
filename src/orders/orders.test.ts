// The orders API and the orders page against a real Postgres. Orders come from signed Stripe events through the real
// webhook route, so the rows are the ones production writes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import pg from "pg";
import { adminRoutes } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { orders, products, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { onServerError, requestLogging } from "../ops/http.ts";
import { setLogSink } from "../ops/log.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { checkoutRoutes } from "../checkout/routes.ts";
import { COOKIE, sessionValid, sessionValue } from "./session.ts";
import { createKey, personForSignIn } from "../governance/keys.ts";
import type { PersonKey } from "../governance/keys.ts";
import { mailingAddress } from "./address.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { MAX_ADMIN_BODY_BYTES } from "../http/query-budget.ts";
import { oversizedPost } from "../http/test-support.ts";

const TOKEN = "orders-admin-token-for-tests";
/** A person's key for each shop (H3: the shared admin token is bound to one shop and never signs in to the page). */
let KEY = "";
let OTHER_KEY = "";
let PERSON: PersonKey;
let COOKIE_HEADER = "";
type Json = Record<string, any>;

describe("orders API and page", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let other: Shop;
  let stripe: FakeStripe;
  let app: Hono;
  const day = (d: number) => Date.UTC(2026, 11, d, 12) / 1000; // noon UTC on 2026-12-<d>

  const api = async (path: string, token: string | null = KEY, org: string = shop.orgId) => {
    const res = await app.request(`/admin/v1/orgs/${org}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.status, json: (await res.json()) as Json };
  };

  /** Puts one order in the database the way production does: a checkout, then a signed `checkout.session.completed` event. */
  let seq = 0;
  async function place(o: { email: string; day: number; paid?: boolean; codes?: string[]; extraCents?: number }) {
    const i = ++seq;
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], o.codes ?? [], o.email);
    const pi = `pi_test_ord_${i}`;
    const event = {
      ...stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) + (o.extraCents ?? 0),
        paymentStatus: o.paid === false ? "unpaid" : "paid", email: o.email, paymentIntent: pi,
      })),
      created: day(o.day),
    };
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    return { pi, sessionId: c.sessionId };
  }

  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("ord");
    shop = await seedShop(t.db, { stockA: 3 });
    other = await seedShop(t.db);
    stripe = new FakeStripe();
    const deps = fakeDeps(stripe);
    app = new Hono();
    app.use("*", requestLogging());
    app.onError(onServerError);
    app.route("/", checkoutRoutes(t.db, deps));
    app.route("/", webhookRoutes(t.db, deps));
    app.route("/", adminRoutes(t.db, { token: TOKEN }));
    KEY = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive" })).key;
    OTHER_KEY = (await createKey(t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Otto" })).key;
    PERSON = (await personForSignIn(t.db, KEY))!;

    await place({ email: "ada@example.com", day: 1 }); // 1001 paid
    await place({ email: "bo@example.com", day: 2, paid: false }); // 1002 pending
    await place({ email: "cy@example.com", day: 3, codes: ["SAVE10"] }); // 1003 paid, discounted
    await place({ email: "di@example.com", day: 4, extraCents: 100 }); // 1004 paid, Stripe charged more than the total
    const last = await place({ email: "ed@example.com", day: 5 }); // 1005 paid, then part refunded
    const refund = stripeEvent("charge.refunded", chargeObject({ paymentIntent: last.pi, amountRefunded: 500, orgId: shop.orgId, id: "ch_test_ord_5", refunds: [{ id: "re_test_ord_5", amount: 500, reason: "requested_by_customer", created: day(5) + 60 }] }));
    assert.equal((await deliver(app, shop.orgId, { ...refund, created: day(5) + 60 })).status, 200);
  });
  after(async () => { restoreLog(); await t.drop(); });

  describe("API", () => {
    test("a missing, wrong or malformed token is refused on the list and on the detail", async () => {
      for (const path of ["/orders", "/orders/1001"]) {
        for (const token of [null, "wrong", `${TOKEN}x`]) {
          const res = await api(path, token);
          assert.equal(res.status, 401);
          assert.equal(res.json.error, "unauthorized");
          assert.equal(typeof res.json.requestId, "string");
          assert.equal(res.json.orders, undefined);
        }
        const basic = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { headers: { authorization: `Basic ${TOKEN}` } });
        assert.equal(basic.status, 401);
      }
    });

    test("the list is newest first and each order carries its number, time, email, totals, status, attention reason and line count", async () => {
      const { status, json } = await api("/orders");
      assert.equal(status, 200);
      assert.deepEqual(json.orders.map((o: Json) => o.number), [1005, 1004, 1003, 1002, 1001]);
      assert.deepEqual(json.pageInfo, { hasNextPage: false, nextCursor: null });
      const [e, d, c, b, a] = json.orders as Json[];
      assert.equal(a.email, "ada@example.com");
      assert.equal(a.created, "2026-12-01T12:00:00.000Z");
      assert.equal(a.currency, "CAD");
      assert.deepEqual(a.totals, { subtotalMinor: "1000", discountMinor: "0", shippingMinor: "500", taxMinor: "0", totalMinor: "1500", capturedMinor: "1500", refundedMinor: "0" });
      assert.equal(a.financialStatus, "paid");
      assert.equal(a.attentionReason, null);
      assert.equal(a.lineCount, 1);
      assert.equal(b.financialStatus, "pending");
      assert.equal(c.totals.discountMinor, "100");
      assert.match(d.attentionReason, /Stripe charged 1600 but the Archway total is 1500/);
      assert.equal(e.financialStatus, "partially_refunded");
      assert.equal(e.totals.refundedMinor, "500");
    });

    test("pages follow the cursor without repeats or gaps, and bad paging input is a 400", async () => {
      const seen: number[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const { json } = await api(`/orders?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
        seen.push(...json.orders.map((o: Json) => o.number));
        cursor = json.pageInfo.nextCursor;
        assert.equal(json.pageInfo.hasNextPage, cursor !== null);
        pages++;
      } while (cursor);
      assert.deepEqual(seen, [1005, 1004, 1003, 1002, 1001]);
      assert.equal(pages, 3);
      for (const bad of ["limit=0", "limit=101", "limit=abc", "cursor=nonsense", "financial_status=bogus", "created_at_min=yesterday", "created_at_max=2026-13-45"]) {
        const res = await api(`/orders?${bad}`);
        assert.equal(res.status, 400, bad);
        assert.equal(typeof res.json.error, "string");
      }
    });

    test("financial_status and the created range filter the list, and a cursor keeps the filter", async () => {
      assert.deepEqual((await api("/orders?financial_status=pending")).json.orders.map((o: Json) => o.number), [1002]);
      assert.deepEqual((await api("/orders?financial_status=paid")).json.orders.map((o: Json) => o.number), [1004, 1003, 1001]);
      assert.deepEqual((await api("/orders?financial_status=refunded")).json.orders, []);
      // A bare date is the whole day: the lower bound starts it, the upper bound ends it.
      assert.deepEqual((await api("/orders?created_at_min=2026-12-02&created_at_max=2026-12-04")).json.orders.map((o: Json) => o.number), [1004, 1003, 1002]);
      assert.deepEqual((await api("/orders?created_at_min=2026-12-03T12:00:01Z")).json.orders.map((o: Json) => o.number), [1005, 1004]);
      const first = (await api("/orders?financial_status=paid&limit=2")).json;
      assert.deepEqual(first.orders.map((o: Json) => o.number), [1004, 1003]);
      const second = (await api(`/orders?financial_status=paid&limit=2&cursor=${first.pageInfo.nextCursor}`)).json;
      assert.deepEqual(second.orders.map((o: Json) => o.number), [1001]);
    });

    test("q search applies before pagination and /orders/summary aggregates the entire selected period on the server", async () => {
      // Order #1001 (ada@example.com) is the oldest of 5 orders, beyond limit=2.
      const byEmail = await api("/orders?limit=2&q=ada@example.com");
      assert.equal(byEmail.status, 200);
      assert.deepEqual(byEmail.json.orders.map((o: Json) => o.number), [1001]);

      const byNumber = await api("/orders?limit=2&q=%231001");
      assert.equal(byNumber.status, 200);
      assert.deepEqual(byNumber.json.orders.map((o: Json) => o.number), [1001]);

      const full = await api("/orders/summary?created_at_min=2026-12-01&created_at_max=2026-12-05");
      assert.equal(full.status, 200);
      assert.equal(full.json.ordersCount, 5);
      assert.equal(full.json.itemsOrdered, 5);
      assert.equal(full.json.fulfilledCount, 0);
      assert.equal(full.json.openUnfulfilledCount, 5);
      assert.equal(full.json.returnsCount, 0);
      assert.ok(Array.isArray(full.json.daily) && full.json.daily.length === 5);

      const allTime = await api("/orders/summary");
      assert.equal(allTime.status, 200);
      assert.equal(allTime.json.openUnfulfilledCount, 5);

      // Closing or fulfilling an order removes it from openUnfulfilledCount immediately.
      await t.db.update(orders).set({ status: "closed" }).where(eq(orders.number, 1001));
      await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(eq(orders.number, 1002));
      const narrowed = await api("/orders/summary");
      assert.equal(narrowed.status, 200);
      assert.equal(narrowed.json.fulfilledCount, 1);
      assert.equal(narrowed.json.openUnfulfilledCount, 3);
      await t.db.update(orders).set({ status: "open" }).where(eq(orders.number, 1001));
      await t.db.update(orders).set({ fulfillmentStatus: "unfulfilled" }).where(eq(orders.number, 1002));

      const window = await api("/orders/summary?created_at_min=2026-12-02&created_at_max=2026-12-04");
      assert.equal(window.status, 200);
      assert.equal(window.json.ordersCount, 3);
      assert.equal(window.json.itemsOrdered, 3);
      assert.equal(window.json.openUnfulfilledCount, 3);

      const isolated = await api("/orders/summary?created_at_min=2026-12-01&created_at_max=2026-12-05", OTHER_KEY, other.orgId);
      assert.equal(isolated.status, 200);
      assert.equal(isolated.json.ordersCount, 0);
      assert.equal(isolated.json.openUnfulfilledCount, 0);

      // Lightweight sidebar badge mode (`?fields=open_unfulfilled`) returns only the open unfulfilled count.
      const badge = await api("/orders/summary?fields=open_unfulfilled");
      assert.equal(badge.status, 200);
      assert.deepEqual(badge.json, { openUnfulfilledCount: 5 });
      const badgeWindow = await api("/orders/summary?fields=open_unfulfilled&created_at_min=2026-12-02&created_at_max=2026-12-04");
      assert.equal(badgeWindow.status, 200);
      assert.deepEqual(badgeWindow.json, { openUnfulfilledCount: 3 });
      const badgeIsolated = await api("/orders/summary?fields=open_unfulfilled", OTHER_KEY, other.orgId);
      assert.equal(badgeIsolated.status, 200);
      assert.deepEqual(badgeIsolated.json, { openUnfulfilledCount: 0 });
      assert.equal((await api("/orders/summary?fields=unknown")).status, 400);
    });

    test("the detail has the order, lines, discounts, payments, refunds, customer, shipping address and Stripe ids, by number, id or legacy id", async () => {
      const { status, json } = await api("/orders/1003");
      assert.equal(status, 200);
      assert.equal(json.order.number, 1003);
      assert.equal(json.order.stripe.checkoutSessionId.startsWith("cs_test_"), true);
      assert.equal(json.order.stripe.paymentIntentId.startsWith("pi_test_ord_"), true);
      assert.equal(json.order.shippingAddress.city, "Toronto");
      assert.equal(json.lines.length, 1);
      assert.equal(json.lines[0].productTitle, "Tee");
      assert.equal(json.lines[0].unitPriceMinor, "1000");
      assert.deepEqual(json.discounts.map((d: Json) => [d.code, d.amountMinor]), [["SAVE10", "100"]]);
      assert.deepEqual(json.paymentTransactions.map((p: Json) => [p.kind, p.status, p.amountMinor, p.stripeObjectId.startsWith("pi_")]), [["sale", "succeeded", "1400", true]]);
      assert.deepEqual(json.refunds, []);
      assert.equal(json.customer.email, "cy@example.com");
      assert.equal(json.customer.firstName, "Ada");

      assert.equal((await api(`/orders/${json.order.id}`)).json.order.number, 1003);
      assert.equal((await api(`/orders/${json.order.legacyId}`)).json.order.number, 1003);

      const refunded = (await api("/orders/1005")).json;
      assert.deepEqual(refunded.paymentTransactions.map((p: Json) => [p.kind, p.amountMinor]), [["sale", "1500"], ["refund", "500"]]);
      assert.equal(refunded.order.stripe.chargeId, "ch_test_ord_5");
    });

    test("the detail lists the refund a Stripe refund event recorded, and none for an order without one", async () => {
      const { json } = await api("/orders/1005");
      assert.deepEqual(json.refunds.map((r: Json) => [r.amountMinor, r.reason, r.stripeRefundId, r.status]), [["500", "requested_by_customer", "re_test_ord_5", "succeeded"]]);
      assert.equal(json.refunds.length, json.paymentTransactions.filter((p: Json) => p.kind === "refund").length);
      assert.deepEqual((await api("/orders/1001")).json.refunds, []);
    });

    test("an unknown, malformed or other org's order is refused, and the only write is tags and a note", async () => {
      assert.equal((await api("/orders/9999")).status, 404);
      assert.equal((await api("/orders/abc")).status, 400);
      assert.equal((await api("/orders/1001", OTHER_KEY, other.orgId)).status, 404, "another org sees nothing of this org's orders");
      assert.deepEqual((await api("/orders", OTHER_KEY, other.orgId)).json.orders, []);
      assert.equal((await api("/orders", KEY, "not-a-uuid")).status, 401, "a key belongs to a shop: no shop, no key");
      // The only write on an order's own path is the tags and note update (lane O, governed: src/orders/order-writes.test.ts); an empty one changes nothing and is refused.
      for (const method of ["POST", "PUT", "DELETE"]) {
        const res = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/1001`, { method, headers: { authorization: `Bearer ${KEY}` }, body: "{}" });
        assert.equal(res.status, 404, method);
      }
      const patch = await app.request(`/admin/v1/orgs/${shop.orgId}/orders/1001`, { method: "PATCH", headers: { authorization: `Bearer ${KEY}` }, body: "{}" });
      assert.equal(patch.status, 400);
    });
  });

  describe("page", () => {
    const get = (path: string, cookie?: string) => app.request(path, { headers: cookie ? { cookie } : {} });
    const signIn = (token: string, url = "/admin/sign-in", next = "/admin/orders") =>
      app.request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(url, "http://localhost").origin }, body: new URLSearchParams({ key: token, next }).toString() });
    const cookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`))!;
    let cookie: string;

    before(async () => { cookie = cookieOf(await signIn(KEY)).split(";")[0]; COOKIE_HEADER = cookie; });

    test("without a session the page asks for the token and shows no order", async () => {
      for (const path of ["/admin/orders", "/admin/orders/1001"]) {
        const res = await get(path);
        assert.equal(res.status, 401);
        const body = await res.text();
        assert.match(body, /name="key"/);
        assert.doesNotMatch(body, /ada@example\.com/);
      }
      const forged = await get("/admin/orders", `${COOKIE}=${"9".repeat(12)}.${"a".repeat(64)}`);
      assert.equal(forged.status, 401);
      assert.equal((await get("/admin/orders", `${COOKIE}=${KEY}`)).status, 401, "the key itself is not a session");
    });

    test("a wrong token sets no cookie; the right one sets an HttpOnly, SameSite=Strict cookie that is not the token", async () => {
      const bad = await signIn("nope");
      assert.equal(bad.status, 401);
      assert.deepEqual(bad.headers.getSetCookie(), []);

      const good = await signIn(KEY, "/admin/sign-in", "/admin/orders/1003");
      assert.equal(good.status, 303);
      assert.equal(good.headers.get("location"), "/admin/orders/1003");
      const header = cookieOf(good);
      assert.match(header, /HttpOnly/i);
      assert.match(header, /SameSite=Strict/i);
      assert.doesNotMatch(header, /;\s*Secure/i, "over plain http there is no Secure flag");
      assert.equal(header.includes(KEY), false);
      assert.match(header, new RegExp(`^${COOKIE}=\\d+\\.[0-9a-f-]{36}\\.[0-9a-f-]{36}\\.[0-9a-f]{32}\\.[0-9a-f]{64};`));

      const secure = cookieOf(await signIn(KEY, "https://archway.test/admin/sign-in"));
      assert.match(secure, /;\s*Secure/i, "over https the cookie is Secure");

      const open = await signIn(KEY, "/admin/sign-in", "https://evil.example/");
      assert.equal(open.headers.get("location"), "/admin/orders", "sign-in never redirects off the orders pages");
    });

    test("the session is an expiring HMAC of the key", () => {
      const now = Date.now();
      const value = sessionValue(PERSON, now);
      assert.equal(sessionValid(value, PERSON, now), true);
      assert.equal(sessionValid(value, { ...PERSON, keySha256: "e".repeat(64) }, now), false, "a rotated key ends its sessions");
      assert.equal(sessionValid(value, PERSON, now + 13 * 3600 * 1000), false, "it expires");
      assert.equal(sessionValid(value.replace(/^\d+/, (n) => String(Number(n) + 100000)), PERSON, now), false, "the expiry cannot be moved");
    });

    test("the list shows number, time, email, lines, money with currency, status and attention flags", async () => {
      const res = await get("/admin/orders", cookie);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-security-policy")!, /default-src 'none'/);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = await res.text();
      for (const text of ["#1005", "ed@example.com", "2026-12-05 12:00 UTC", "CAD 15.00", "partially refunded", "Needs attention", "Stripe charged 1600"]) assert.ok(body.includes(text), text);
      assert.ok(body.indexOf("#1005") < body.indexOf("#1001"), "newest first");
      const filtered = await (await get("/admin/orders?financial_status=pending", cookie)).text();
      assert.ok(filtered.includes("#1002") && !filtered.includes("#1001"));
      assert.equal((await get("/admin/orders?financial_status=bogus", cookie)).status, 400);
    });

    test("the detail shows lines, discounts, payments, addresses and links to the Stripe test dashboard", async () => {
      const [order] = await t.db.select().from(orders).where(eq(orders.number, 1003));
      const body = await (await get("/admin/orders/1003", cookie)).text();
      for (const text of ["Order #1003", "SAVE10", "CAD 14.00", "CAD 1.00", "1 Main St", "Toronto", "Ada Lovelace"]) assert.ok(body.includes(text), text);
      assert.ok(body.includes(`href="https://dashboard.stripe.com/test/payments/${order.stripePaymentIntentId}"`));
      assert.ok(body.includes(`href="https://dashboard.stripe.com/test/checkout/sessions/${order.stripeCheckoutSessionId}"`));
      assert.match(body, /rel="noopener noreferrer"/);
      assert.equal((await get("/admin/orders/9999", cookie)).status, 404);
      assert.equal((await get("/admin/orders/1003?org=00000000-0000-4000-8000-000000000000", cookie)).status, 404);
    });

    test("the page has no write action", async () => {
      const body = await (await get("/admin/orders/1003", cookie)).text();
      const forms = [...body.matchAll(/<form[^>]*>/g)].map((m) => m[0]);
      assert.deepEqual(forms, ['<form method="post" action="/admin/sign-out">']);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        assert.equal((await app.request("/admin/orders/1003", { method, headers: { cookie } })).status, 404, method);
      }
    });

    test("hostile text from the database is escaped everywhere it appears", async () => {
      const evil = `<script>alert("pwn")</script><img src=x onerror=alert(1)>`;
      // The order lines are append-only, so the hostile names go in the way a real one would: on the product, before the checkout copies it.
      await t.db.update(products).set({ title: evil }).where(eq(products.orgId, shop.orgId));
      await t.db.update(variants).set({ title: `"><b>variant</b>`, sku: `<i>sku</i>` }).where(eq(variants.id, shop.B.id));
      const placed = await place({ email: `"><svg onload=alert(1)>@example.com`, day: 6 });
      const [order] = await t.db.select().from(orders).where(eq(orders.stripeCheckoutSessionId, placed.sessionId));
      await t.db.update(orders).set({
        note: `<b>note</b>`, attentionReason: `<u>reason</u> & more`,
        shippingAddress: mailingAddress({ name: `<script>x</script>`, address1: `<a href="javascript:alert(1)">1 Main</a>`, city: "T" }),
      }).where(eq(orders.id, order.id));
      const path = `/admin/orders/${order.number}`;
      for (const url of ["/admin/orders", path]) {
        const body = await (await get(url, cookie)).text();
        assert.doesNotMatch(body, /<script>alert/i, url);
        assert.doesNotMatch(body, /<img src=x/i, url);
        assert.doesNotMatch(body, /<svg onload/i, url);
        assert.doesNotMatch(body, /<b>note|<u>reason|<i>sku|<b>variant|<a href="javascript/i, url);
        assert.equal([...body.matchAll(/<script/gi)].length, 0, `${url} has no script element at all`);
      }
      const detail = await (await get(path, cookie)).text();
      assert.ok(detail.includes("&lt;u&gt;reason&lt;/u&gt; &amp; more"), "the reason shows as text");
      assert.ok(detail.includes("&lt;script&gt;alert(&quot;pwn&quot;)&lt;/script&gt;"), "the product name shows as text");
      assert.ok(detail.includes("&lt;a href=&quot;javascript:alert(1)&quot;&gt;"), "the address shows as text");
    });
  });
  test("the Payments table and the Stripe charged line show amounts in the currency Stripe reported, not the checkout's", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], "gus@example.com");
    const total = Number(c.checkout.totalMinor);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: total, currency: "usd", email: "gus@example.com", paymentIntent: "pi_test_usd" })));
    const [order] = await t.db.select().from(orders).where(eq(orders.stripePaymentIntentId, "pi_test_usd"));
    assert.equal(order.currency, "CAD");
    const html = await (await app.request(`/admin/orders/${order.number}`, { headers: { cookie: COOKIE_HEADER } })).text();
    const payments = html.slice(html.indexOf("<h2>Payments</h2>"));
    assert.match(payments, /<td class="num">USD 15\.00<\/td>/, "the sale row is in USD, the currency Stripe took it in");
    assert.match(html, /Stripe charged<\/dt><dd>USD 15\.00/);
    assert.match(html, /Total<\/strong><\/dt><dd><strong>CAD 15\.00/, "the order's own totals stay in the checkout currency");
  });

  describe("ending a hold", () => {
    const post = (ref: string, body: unknown, token: string | null = KEY, org: string = shop.orgId) =>
      app.request(`/admin/v1/orgs/${org}/orders/${ref}/hold`, {
        method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const good = { resolution: "released", by: "mike", note: "paid in full, checked in Stripe" };

    test("a missing or wrong token is refused before anything is read", async () => {
      assert.equal((await post("1004", good, null)).status, 401);
      assert.equal((await post("1004", good, "wrong-token")).status, 401);
      const [still] = await t.db.select().from(orders).where(eq(orders.number, 1004));
      assert.equal(still.holdResolution, null);
    });

    test("a body without a known resolution, a reason, an unknown field, or an order that is not held or unknown, is refused", async () => {
      for (const body of ["not json", [], { ...good, resolution: "ignored" }, { ...good, by: "" }, { ...good, note: "   " }, { ...good, by: "x".repeat(501) }, { ...good, extra: true }]) {
        const res = await post("1004", body);
        assert.equal(res.status, 400, JSON.stringify(body).slice(0, 40));
        const json = (await res.json()) as Json;
        assert.ok(Array.isArray(json.userErrors) && json.userErrors.length >= 1);
      }
      assert.equal((await post("1001", good)).status, 409, "an order that is not held");
      assert.equal((await post("9999", good)).status, 404);
      assert.equal((await post("1004", good, OTHER_KEY, other.orgId)).status, 404, "another org cannot reach this order");
    });

    test("releasing a hold through the API starts the confirmation email at once, without waiting for a cron", async () => {
      const sent: string[] = [];
      const email = { from: "Test Shop <orders@shop.example>", allowedRecipients: null, publicUrl: "http://archway.test", transport: { name: "recording", send: async (m: { to: string; subject: string }) => { sent.push(`${m.to}: ${m.subject}`); } } } as never;
      const mailing = new Hono().route("/", adminRoutes(t.db, { token: TOKEN }, email));
      await place({ email: "fay@example.com", day: 6, extraCents: 100 }); // held: Stripe charged more than the total
      const [held] = await t.db.select().from(orders).where(eq(orders.email, "fay@example.com"));
      assert.ok(held.holdReason);
      const res = await mailing.request(`/admin/v1/orgs/${shop.orgId}/orders/${held.number}/hold`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` }, body: JSON.stringify({ resolution: "released", note: "verified without by" }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as Json;
      assert.deepEqual([body.order.hold.resolvedBy, body.order.hold.note], ["Olive", "verified without by"]);
      await settleBackgroundEmails();
      // The deliverer serves every order that is waiting in the outbox; the one that was held is among them, and sent once.
      assert.deepEqual(sent.filter((line) => line.startsWith("fay@")), [`fay@example.com: Order #${held.number} confirmed`]);
    });

    test("the held order shows its hold in the list and the detail, and ending it records the key identity as actor and keeps by as a display note", async () => {
      const held = (await api("/orders/1004")).json;
      assert.match(held.order.hold.reason, /Stripe charged 1600/);
      assert.equal(held.order.hold.resolution, null);
      assert.ok((await api("/orders")).json.orders.some((o: Json) => o.number === 1004 && o.hold?.reason));
      assert.match(await (await app.request("/admin/orders/1004", { headers: { cookie: COOKIE_HEADER } })).text(), /On hold/);

      const res = await post("1004", good);
      assert.equal(res.status, 200);
      const done = ((await res.json()) as Json).order;
      assert.deepEqual([done.hold.resolution, done.hold.resolvedBy, done.hold.reason], ["released", "Olive", null]);
      const detail = (await api("/orders/1004")).json;
      assert.deepEqual([detail.order.hold.resolution, detail.order.hold.resolvedBy, detail.order.hold.note], ["released", "Olive", "paid in full, checked in Stripe (by: mike)"]);
      assert.ok(detail.order.hold.resolvedAt);
      assert.equal((await post("1004", good)).status, 409, "a hold ends once");
      assert.match(await (await app.request("/admin/orders/1004", { headers: { cookie: COOKIE_HEADER } })).text(), /Hold ended: released/);
    });
  });

});

describe("orders API imported filter", () => {
  let shared: Awaited<ReturnType<typeof testDatabase>>;
  let onlyOwn: OrderWorld;
  let onlyImported: OrderWorld;
  let mixed: OrderWorld;

  async function importShopifyOrder(w: OrderWorld, o: { sourceId: string; email: string; processedAt: string; quantity: number }) {
    return w.ok("POST", "/orders/import", {
      email: o.email,
      sourceIdentifier: o.sourceId,
      currency: "CAD",
      processedAt: o.processedAt,
      financialStatus: "PAID",
      totalMinor: 1000 * o.quantity,
      lineItems: [{ title: "Imported Tee", quantity: o.quantity, priceMinor: 1000 }],
    }, 201) as Promise<{ id: string; number: number }>;
  }

  before(async () => {
    shared = await testDatabase("ordimp");
    onlyOwn = await orderWorld("ordimp_own", { shared });
    onlyImported = await orderWorld("ordimp_imp", { shared });
    mixed = await orderWorld("ordimp_mix", { shared });
  });

  after(async () => {
    await Promise.all([onlyOwn.done(), onlyImported.done(), mixed.done()]);
    await shared.drop();
  });

  test("only own orders: unfiltered and imported=false return them, imported=true is empty", async () => {
    const first = await onlyOwn.place([{ variant: onlyOwn.shop.B, quantity: 1 }], { email: "own1@example.com" });
    const second = await onlyOwn.place([{ variant: onlyOwn.shop.B, quantity: 2 }], { email: "own2@example.com" });

    const all = await onlyOwn.ok("GET", "/orders", undefined);
    const own = await onlyOwn.ok("GET", "/orders?imported=false", undefined);
    const imp = await onlyOwn.ok("GET", "/orders?imported=true", undefined);

    assert.deepEqual((all.orders as Json[]).map((o) => o.number), [second.number, first.number]);
    assert.deepEqual((own.orders as Json[]).map((o) => o.number), [second.number, first.number]);
    assert.deepEqual((own.orders as Json[]).map((o) => [o.lineCount, o.itemCount]), [[1, 2], [1, 1]]);
    assert.deepEqual(own.pageInfo, { hasNextPage: false, nextCursor: null });
    assert.deepEqual(imp.orders, []);
    assert.deepEqual(imp.pageInfo, { hasNextPage: false, nextCursor: null });
  });

  test("only imported orders: unfiltered and imported=true return them, imported=false is empty", async () => {
    const first = await importShopifyOrder(onlyImported, { sourceId: "imp-only-1", email: "imp1@example.com", processedAt: "2026-01-10T12:00:00Z", quantity: 2 });
    const second = await importShopifyOrder(onlyImported, { sourceId: "imp-only-2", email: "imp2@example.com", processedAt: "2026-01-11T12:00:00Z", quantity: 3 });

    const all = await onlyImported.ok("GET", "/orders", undefined);
    const own = await onlyImported.ok("GET", "/orders?imported=false", undefined);
    const imp = await onlyImported.ok("GET", "/orders?imported=true", undefined);

    assert.deepEqual((all.orders as Json[]).map((o) => o.number), [second.number, first.number]);
    assert.deepEqual(own.orders, []);
    assert.deepEqual(own.pageInfo, { hasNextPage: false, nextCursor: null });
    assert.deepEqual((imp.orders as Json[]).map((o) => o.number), [second.number, first.number]);
    assert.deepEqual((imp.orders as Json[]).map((o) => [o.lineCount, o.itemCount]), [[1, 3], [1, 2]]);
    assert.deepEqual(imp.pageInfo, { hasNextPage: false, nextCursor: null });
  });

  test("both kinds: filters cleanly, refuses unknown values with 400, and pages to the second page without mixing", async () => {
    const imp1 = await importShopifyOrder(mixed, { sourceId: "mix-imp-1", email: "mix-i1@example.com", processedAt: "2026-02-01T12:00:00Z", quantity: 1 });
    const own1 = await mixed.place([{ variant: mixed.shop.B, quantity: 1 }], { email: "mix-o1@example.com" });
    const imp2 = await importShopifyOrder(mixed, { sourceId: "mix-imp-2", email: "mix-i2@example.com", processedAt: "2026-02-02T12:00:00Z", quantity: 2 });
    const own2 = await mixed.place([{ variant: mixed.shop.B, quantity: 2 }], { email: "mix-o2@example.com" });
    const imp3 = await importShopifyOrder(mixed, { sourceId: "mix-imp-3", email: "mix-i3@example.com", processedAt: "2026-02-03T12:00:00Z", quantity: 3 });
    const own3 = await mixed.place([{ variant: mixed.shop.B, quantity: 3 }], { email: "mix-o3@example.com" });

    const ownNumbers = new Set([own1.number, own2.number, own3.number]);
    const impNumbers = new Set([imp1.number, imp2.number, imp3.number]);

    // Without the filter every order appears unchanged.
    const all = await mixed.ok("GET", "/orders", undefined);
    assert.equal((all.orders as Json[]).length, 6);

    // Unknown filter values are refused with 400, the same way the other filters refuse them.
    for (const bad of ["bogus", "yes", "no", "1", "0", "shopify", "TRUE"]) {
      const res = await mixed.admin("GET", `/orders?imported=${bad}`);
      assert.equal(res.status, 400, bad);
      assert.match(String(res.json.error), /imported must be one of true, false/);
      assert.ok(Array.isArray(res.json.userErrors) && res.json.userErrors.length >= 1, bad);
    }

    // Second page with imported=false returns only own orders with exact counts and no duplicates.
    const ownPage1 = await mixed.ok("GET", "/orders?imported=false&limit=2", undefined);
    assert.equal((ownPage1.orders as Json[]).length, 2);
    assert.equal(ownPage1.pageInfo.hasNextPage, true);
    assert.ok(typeof ownPage1.pageInfo.nextCursor === "string");
    const ownPage2 = await mixed.ok("GET", `/orders?imported=false&limit=2&cursor=${ownPage1.pageInfo.nextCursor}`, undefined);
    assert.equal((ownPage2.orders as Json[]).length, 1);
    assert.deepEqual(ownPage2.pageInfo, { hasNextPage: false, nextCursor: null });
    const pagedOwn = [...(ownPage1.orders as Json[]), ...(ownPage2.orders as Json[])];
    assert.deepEqual(new Set(pagedOwn.map((o) => o.number)), ownNumbers);
    assert.equal(pagedOwn.some((o) => impNumbers.has(o.number)), false);
    assert.deepEqual(pagedOwn.map((o) => o.itemCount).sort((a, b) => a - b), [1, 2, 3]);

    // Second page with imported=true returns only imported orders with exact counts and no duplicates.
    const impPage1 = await mixed.ok("GET", "/orders?imported=true&limit=2", undefined);
    assert.equal((impPage1.orders as Json[]).length, 2);
    assert.equal(impPage1.pageInfo.hasNextPage, true);
    assert.ok(typeof impPage1.pageInfo.nextCursor === "string");
    const impPage2 = await mixed.ok("GET", `/orders?imported=true&limit=2&cursor=${impPage1.pageInfo.nextCursor}`, undefined);
    assert.equal((impPage2.orders as Json[]).length, 1);
    assert.deepEqual(impPage2.pageInfo, { hasNextPage: false, nextCursor: null });
    const pagedImp = [...(impPage1.orders as Json[]), ...(impPage2.orders as Json[])];
    assert.deepEqual(new Set(pagedImp.map((o) => o.number)), impNumbers);
    assert.equal(pagedImp.some((o) => ownNumbers.has(o.number)), false);
    assert.deepEqual(pagedImp.map((o) => o.itemCount).sort((a, b) => a - b), [1, 2, 3]);
  });

  test("enforces bounded request bodies (413) on orders, governance, importer, and gift-card JSON endpoints", async () => {
    const orgId = mixed.shop.orgId;
    const owner = await createKey(mixed.db, { orgId, kind: "person", role: "owner", display: "Bounds Owner" });
    const auth = { authorization: `Bearer ${owner.key}` };
    const paths = [
      `/admin/v1/orgs/${orgId}/orders/1001/hold`,
      `/admin/v1/orgs/${orgId}/orders/1001/refunds/suggest`,
      `/admin/v1/orgs/${orgId}/orders/1001/refunds`,
      `/admin/v1/orgs/${orgId}/approvals/00000000-0000-4000-8000-000000000001/approve`,
      `/admin/v1/orgs/${orgId}/approvals/00000000-0000-4000-8000-000000000001/reject`,
      `/admin/v1/orgs/${orgId}/imports/records/preview`,
      `/admin/v1/orgs/${orgId}/imports/resolve-metafields`,
      `/admin/v1/orgs/${orgId}/gift-cards/balance`,
    ];
    for (const path of paths) {
      const { req, canceled } = oversizedPost(path, MAX_ADMIN_BODY_BYTES, "application/json", auth);
      const res = await mixed.app.request(req);
      assert.equal(res.status, 413, `${path} must reject oversized body with 413`);
      assert.ok(canceled(), `${path} must cancel stream past cap`);
      assert.equal(res.headers.get("cache-control"), "no-store", `${path} must set Cache-Control: no-store`);
    }
  });

  test("GET /orders/:idOrNumber shares a read-only transaction under forced tenant RLS without exhausting the pool", async (ctx) => {
    const { admin, app: restricted } = await restrictedTestDatabase(ctx, "ord_ro_tx");
    const rShop = await seedShop(admin.db, { stockB: 3 });
    const rStripe = new FakeStripe();
    const rDeps = fakeDeps(rStripe);
    const setupApp = new Hono();
    setupApp.route("/", checkoutRoutes(admin.db, rDeps));
    setupApp.route("/", webhookRoutes(admin.db, rDeps));
    const c = await beginCheckout(setupApp, rShop, rStripe, [{ variant: rShop.B, quantity: 1 }], [], "rotx@example.com");
    const ev = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: c.checkout.id, orgId: rShop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "paid", email: "rotx@example.com", paymentIntent: "pi_rotx_1",
    }));
    assert.equal((await deliver(setupApp, rShop.orgId, ev)).status, 200);
    const owner = await createKey(admin.db, { orgId: rShop.orgId, kind: "person", role: "owner", display: "RO Owner" });

    const rApp = new Hono();
    rApp.route("/", adminRoutes(restricted.db, {}));

    let acquires = 0;
    const onAcquire = () => { acquires++; };
    restricted.pool.on("acquire", onAcquire);
    try {
      const detail = await rApp.request(`/admin/v1/orgs/${rShop.orgId}/orders/1001`, {
        headers: { authorization: `Bearer ${owner.key}` },
      });
      assert.equal(detail.status, 200);
      assert.equal(detail.headers.get("cache-control"), "no-store");
      const json = (await detail.json()) as { order: { number: number }; lines: unknown[] };
      assert.equal(json.order.number, 1001);
      assert.equal(json.lines.length, 1);
      // Auth check (1) + read-only transaction(s) for getOrder's 15 parallel queries: far below 15 independent pool acquisitions.
      assert.ok(acquires <= 4, `expected getOrder to share a read-only transaction (<= 4 pool acquires), got ${acquires}`);
    } finally {
      restricted.pool.off("acquire", onAcquire);
    }

    // All multi-query order admin/comments GET routes run inside withReadOnlyOrgTx with zero pg.Client overlap.
    const active = new WeakMap<pg.Client, number>();
    let overlaps = 0;
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = new Proxy(original, {
      apply(query, client: pg.Client, args) {
        const pending = active.get(client) ?? 0;
        if (pending) overlaps++;
        active.set(client, pending + 1);
        const done = () => active.set(client, active.get(client)! - 1);
        const cb = args.at(-1);
        if (typeof cb === "function") args[args.length - 1] = (...v: unknown[]) => { done(); return cb(...v); };
        const res = Reflect.apply(query, client, args);
        if (res instanceof Promise) res.then(done, done);
        return res;
      },
    });
    try {
      for (const suffix of [
        "/orders/1001/fulfillments?includeEvents=true",
        "/orders/1001/fulfillment-orders",
        "/orders/1001/packing-slip",
        "/orders/1001/edits",
        "/orders/1001/edit-sessions",
        "/orders/1001/risk",
        "/orders/1001/post-purchase-offers",
        "/orders/1001/comments",
      ]) {
        const res = await rApp.request(`/admin/v1/orgs/${rShop.orgId}${suffix}`, {
          headers: { authorization: `Bearer ${owner.key}` },
        });
        assert.equal(res.status, 200, suffix);
      }
      assert.equal(overlaps, 0);
    } finally {
      pg.Client.prototype.query = original;
    }
  });

  test("GET /orders/:idOrNumber/fulfillments?includeEvents=true batch-loads events in 1 query and matches /fulfillments/:id/events", async () => {
    const order = await mixed.place([{ variant: mixed.shop.B, quantity: 2 }]);
    const lineId = (await mixed.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [mixed.shop.orgId, order.id])).rows[0].id as string;
    const f1 = await mixed.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineId, quantity: 1 }], trackingNumber: "TRK-EV-1" }, 201);
    const f2 = await mixed.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineId, quantity: 1 }], trackingNumber: "TRK-EV-2" }, 201);
    const f1Id = f1.fulfillment.id as string;
    const f2Id = f2.fulfillment.id as string;
    await mixed.ok("POST", `/fulfillments/${f1Id}/events`, { status: "IN_TRANSIT", message: "Departed hub", happenedAt: "2026-12-01T10:00:00.000Z" }, 201);
    await mixed.ok("POST", `/fulfillments/${f1Id}/events`, { status: "OUT_FOR_DELIVERY", message: "On vehicle", happenedAt: "2026-12-02T09:00:00.000Z" }, 201);

    // Default and includeEvents=false omit events; invalid value returns 400.
    const plain = await mixed.ok("GET", `/orders/${order.number}/fulfillments`, undefined);
    assert.equal(plain.fulfillments.length, 2);
    assert.equal("events" in plain.fulfillments[0], false);
    const explicitFalse = await mixed.ok("GET", `/orders/${order.number}/fulfillments?includeEvents=false`, undefined);
    assert.equal("events" in explicitFalse.fulfillments[0], false);
    assert.equal((await mixed.admin("GET", `/orders/${order.number}/fulfillments?includeEvents=maybe`)).status, 400);

    // includeEvents=true fetches all fulfillment events in a single batched query.
    let eventQueries = 0;
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = new Proxy(original, {
      apply(query, client, args) {
        const text = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
        if (/\bcm__fulfillment_events\b/i.test(text)) eventQueries++;
        return Reflect.apply(query, client, args);
      },
    });
    let withEvents: { fulfillments: { id: string; events: unknown[] }[] };
    try {
      withEvents = (await mixed.ok("GET", `/orders/${order.number}/fulfillments?includeEvents=true`, undefined)) as { fulfillments: { id: string; events: unknown[] }[] };
    } finally {
      pg.Client.prototype.query = original;
    }
    assert.equal(eventQueries, 1, `expected 1 batched fulfillment_events query, got ${eventQueries}`);

    const directF1Events = (await mixed.ok("GET", `/fulfillments/${f1Id}/events`, undefined)).events;
    const row1 = withEvents.fulfillments.find((f) => f.id === f1Id)!;
    const row2 = withEvents.fulfillments.find((f) => f.id === f2Id)!;
    assert.deepEqual(row1.events, directF1Events);
    assert.equal(row1.events.length, 2);
    assert.deepEqual(row2.events, []);
  });
});
