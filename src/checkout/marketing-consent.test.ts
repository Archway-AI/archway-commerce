// Contact asks "Email me with news and offers" the way Shopify's checkout does. The shop can preselect by delivery country. The choice
// is kept on the open checkout (a hidden attribute) and, when the order is made, recorded as the customer's consent with source "checkout".
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { carts, checkouts, checkoutSettings, customerConsents, customers, orders } from "../db/schema.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, sessionObject, seedShop, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const KEY = "_accepts_marketing";

describe("marketing consent at checkout", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  before(async () => {
    t = await testDatabase("mkt");
    shop = await seedShop(t.db, { stockA: 100 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });
  after(async () => { await t.drop(); });

  const begin = () => beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
  const attributesOf = async (id: string) => (await t.db.select({ a: checkouts.attributes }).from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, id))))[0].a;
  const cartAttributes = async (id: string, orgId = shop.orgId) => (await t.db.select({ a: carts.attributes }).from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, id))))[0].a;
  const post = (token: string, body: unknown) => app.request(`/checkouts/cn/${token}`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify(body) });

  test("Contact carries the checkbox: unchecked, optional, in the page's own HTML", async () => {
    const c = await begin();
    const html = await (await app.request(`/checkouts/cn/${c.cart.token}?key=${c.cart.key}`)).text();
    assert.match(html, /<input[^>]*type="checkbox"[^>]*id="f-marketing"[^>]*name="marketing"/);
    assert.ok(!/id="f-marketing"[^>]*(required|checked)/.test(html), "optional and unchecked");
    assert.match(html, /<label[^>]*for="f-marketing"[^>]*>Email me with news and offers<\/label>/);
  });

  test("checking and unchecking keep the shopper's explicit choice on checkout and cart", async () => {
    const c = await begin();
    assert.equal((await post(c.cart.token, { sessionId: c.sessionId, acceptsMarketing: true })).status, 204);
    assert.deepEqual((await attributesOf(c.checkout.id)).filter((a) => a.key === KEY), [{ key: KEY, value: "true" }]);
    assert.deepEqual((await cartAttributes(c.cart.id)).filter((a) => a.key === KEY), [{ key: KEY, value: "true" }], "the cart keeps it for the next checkout");
    assert.equal((await post(c.cart.token, { sessionId: c.sessionId, acceptsMarketing: false })).status, 204);
    assert.deepEqual((await attributesOf(c.checkout.id)).filter((a) => a.key === KEY), [{ key: KEY, value: "false" }]);
    assert.deepEqual((await cartAttributes(c.cart.id)).filter((a) => a.key === KEY), [{ key: KEY, value: "false" }]);
  });

  test("a configured delivery country shows the shop's preselection until the shopper makes a choice", async () => {
    const local = await seedShop(t.db);
    await t.db.insert(checkoutSettings).values({ orgId: local.orgId, emailMarketingLabel: "Tips & news", emailMarketingPreselectCountries: ["CA"] });
    const c = await beginCheckout(app, local, stripe, [{ variant: local.A, quantity: 1 }]);
    const reopen = async () => (await app.request(`/checkouts/cn/${c.cart.token}?key=${c.cart.key}`)).text();
    const page = await reopen();
    assert.match(page, /data-marketing-countries="CA"/);
    assert.match(page, /id="f-marketing"[^>]*checked/);
    assert.match(page, /for="f-marketing">Tips &amp; news/);
    assert.equal((await cartAttributes(c.cart.id, local.orgId)).some((a) => a.key === KEY), false, "displaying the default does not record consent");
    const stillUndecided = await reopen();
    assert.match(stillUndecided, /id="f-marketing"[^>]*checked/);
    assert.match(stillUndecided, /for="f-marketing">Tips &amp; news/);
    const sessionId = /data-session-id="([^"]+)"/.exec(stillUndecided)?.[1];
    assert.equal((await post(c.cart.token, { sessionId, acceptsMarketing: false })).status, 204);
    const declined = await reopen();
    assert.doesNotMatch(declined, /data-marketing-countries|id="f-marketing"[^>]*checked/);
    assert.match(declined, /for="f-marketing">Tips &amp; news/);
    const other = testApp(t.db, fakeDeps(stripe, { shippingCountries: ["US"] }));
    const outside = await beginCheckout(other, local, stripe, [{ variant: local.B, quantity: 1 }]);
    const us = await (await other.request(`/checkouts/cn/${outside.cart.token}?key=${outside.cart.key}`)).text();
    assert.match(us, /value="US"[^>]*selected/);
    assert.doesNotMatch(us, /id="f-marketing"[^>]*checked/);
  });

  test("a page that is opened again shows the box as the shopper left it", async () => {
    const c = await begin();
    await post(c.cart.token, { sessionId: c.sessionId, acceptsMarketing: true });
    const html = await (await app.request(`/checkouts/cn/${c.cart.token}?key=${c.cart.key}`)).text();
    assert.match(html, /<input[^>]*type="checkbox"[^>]*id="f-marketing"[^>]*checked/);
  });

  test("the session id and the cart token must belong together; a wrong one changes nothing and says 404", async () => {
    const a = await begin();
    const b = await begin();
    assert.equal((await post(a.cart.token, { sessionId: b.sessionId, acceptsMarketing: true })).status, 404);
    assert.equal((await post(a.cart.token, { sessionId: "cs_test_nope", acceptsMarketing: true })).status, 404);
    assert.deepEqual((await attributesOf(a.checkout.id)).filter((x) => x.key === KEY), []);
    assert.deepEqual((await attributesOf(b.checkout.id)).filter((x) => x.key === KEY), []);
  });

  test("a body that is not { sessionId, acceptsMarketing: boolean } is 400", async () => {
    const c = await begin();
    for (const body of [{}, { sessionId: c.sessionId }, { sessionId: c.sessionId, acceptsMarketing: "yes" }, { acceptsMarketing: true }]) {
      assert.equal((await post(c.cart.token, body)).status, 400, JSON.stringify(body));
    }
  });

  let n = 0;
  const pay = async (c: Awaited<ReturnType<typeof begin>>, email: string, country = "CA") => {
    const { orgId } = c.checkout;
    const res = await deliver(app, orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: c.checkout.id, orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor),
      email, paymentIntent: `pi_mkt_${++n}`, address: { country },
    })));
    assert.equal(res.status, 200);
    const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email)));
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, c.checkout.id)));
    return { customer, order };
  };

  for (const [name, country, decline, expected] of [
    ["leaving a preselected box checked subscribes once at payment", "CA", false, true],
    ["an explicit no overrides the preselected country", "CA", true, false],
    ["changing delivery to a country without preselection records no consent", "US", false, false],
  ] as const) {
    test(name, async () => {
      const local = await seedShop(t.db);
      const { orgId } = local;
      await t.db.insert(checkoutSettings).values({ orgId, emailMarketingPreselectCountries: ["CA"] });
      const page = testApp(t.db, fakeDeps(stripe, { shippingCountries: ["CA", "US"] }));
      const c = await beginCheckout(page, local, stripe, [{ variant: local.A, quantity: 1 }]);
      if (decline) assert.equal((await post(c.cart.token, { sessionId: c.sessionId, acceptsMarketing: false })).status, 204);
      const { customer } = await pay(c, "checkout@example.com", country);
      assert.equal(customer.acceptsMarketing, expected);
      const rows = await t.db.select().from(customerConsents).where(and(eq(customerConsents.orgId, orgId), eq(customerConsents.customerId, customer.id)));
      assert.deepEqual(rows.map((r) => [r.channel, r.state, r.source]), expected ? [["email", "subscribed", "checkout"]] : []);
      if (!decline) assert.ok(!(await cartAttributes(c.cart.id, orgId)).some((a) => a.key === KEY));
    });
  }

  test("a shop changing its defaults after checkout opens cannot add or restore preselection", async () => {
    for (const enabled of [false, true]) {
      const local = await seedShop(t.db);
      const { orgId } = local;
      await t.db.insert(checkoutSettings).values({ orgId, emailMarketingPreselectCountries: enabled ? ["CA"] : [] });
      const c = await beginCheckout(app, local, stripe, [{ variant: local.A, quantity: 1 }]);
      await t.db.update(checkoutSettings).set({ emailMarketingPreselectCountries: enabled ? [] : ["CA"] }).where(eq(checkoutSettings.orgId, orgId));
      assert.equal((await pay(c, "changed@example.com")).customer.acceptsMarketing, false);
    }
  });

  test("a hosted payment page without our checkbox cannot apply its default", async () => {
    const local = await seedShop(t.db);
    await t.db.insert(checkoutSettings).values({ orgId: local.orgId, emailMarketingPreselectCountries: ["CA"] });
    const hosted = testApp(t.db, fakeDeps(stripe, { checkoutUi: "hosted" }));
    const c = await beginCheckout(hosted, local, stripe, [{ variant: local.A, quantity: 1 }]);
    assert.equal((await pay(c, "hosted@example.com")).customer.acceptsMarketing, false);
  });

  test("a paid order whose shopper checked the box subscribes the customer, source checkout, and the hidden attribute does not reach the order", async () => {
    const c = await begin();
    await post(c.cart.token, { sessionId: c.sessionId, acceptsMarketing: true });
    const { customer, order } = await pay(c, "yes@example.com");
    assert.equal(customer.acceptsMarketing, true);
    assert.equal(customer.marketingConsentSource, "checkout");
    const rows = await t.db.select().from(customerConsents).where(and(eq(customerConsents.orgId, shop.orgId), eq(customerConsents.customerId, customer.id)));
    assert.deepEqual(rows.map((r) => [r.channel, r.state, r.source]), [["email", "subscribed", "checkout"]]);
    assert.ok(!(order.attributes ?? []).some((a) => a.key === KEY), "the order's attributes are the shopper's, not ours");
  });

  test("an order whose shopper left it unchecked records no consent", async () => {
    const c = await begin();
    const { customer } = await pay(c, "no@example.com");
    assert.equal(customer.acceptsMarketing, false);
    assert.deepEqual(await t.db.select().from(customerConsents).where(and(eq(customerConsents.orgId, shop.orgId), eq(customerConsents.customerId, customer.id))), []);
  });

  test("missing, cross-site, null, or downgraded Origin is refused (403) and non-JSON Content-Type is refused (415)", async () => {
    const c = await begin();
    for (const badOrigin of ["", "null", "https://evil.example", "http://localhost.evil.example"]) {
      const res = await app.request(`/checkouts/cn/${c.cart.token}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(badOrigin ? { origin: badOrigin } : {}) },
        body: JSON.stringify({ sessionId: c.sessionId, acceptsMarketing: true }),
      });
      assert.equal(res.status, 403, badOrigin || "(missing origin)");
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    const downgraded = await app.request(`/checkouts/cn/${c.cart.token}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", "x-forwarded-proto": "https" },
      body: JSON.stringify({ sessionId: c.sessionId, acceptsMarketing: true }),
    });
    assert.equal(downgraded.status, 403);
    const nonJson = await app.request(`/checkouts/cn/${c.cart.token}`, {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "http://localhost" },
      body: JSON.stringify({ sessionId: c.sessionId, acceptsMarketing: true }),
    });
    assert.equal(nonJson.status, 415);
    assert.deepEqual((await attributesOf(c.checkout.id)).filter((a) => a.key === KEY), [], "refused requests mutate nothing");
  });

  test("an unchecked box is silence, not an unsubscribe: a later order with the box left alone keeps the earlier yes", async () => {
    const first = await begin();
    await post(first.cart.token, { sessionId: first.sessionId, acceptsMarketing: true });
    const { customer } = await pay(first, "again@example.com");
    assert.equal(customer.acceptsMarketing, true);
    const second = await begin();
    const after = await pay(second, "again@example.com");
    assert.equal(after.customer.acceptsMarketing, true, "an unchecked box is silence, not an unsubscribe");
  });
});
