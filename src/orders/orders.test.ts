// The orders API and the orders page against a real Postgres. Orders come from signed Stripe events through the real
// webhook route, so the rows are the ones production writes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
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
      assert.equal(full.json.returnsCount, 0);
      assert.ok(Array.isArray(full.json.daily) && full.json.daily.length === 5);

      const window = await api("/orders/summary?created_at_min=2026-12-02&created_at_max=2026-12-04");
      assert.equal(window.status, 200);
      assert.equal(window.json.ordersCount, 3);
      assert.equal(window.json.itemsOrdered, 3);

      const isolated = await api("/orders/summary?created_at_min=2026-12-01&created_at_max=2026-12-05", OTHER_KEY, other.orgId);
      assert.equal(isolated.status, 200);
      assert.equal(isolated.json.ordersCount, 0);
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
