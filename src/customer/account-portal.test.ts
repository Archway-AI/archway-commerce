// The hosted account portal (/account) end to end: the emailed-code sign-in, the session cookie, every page and form, and the ways a session
// ends or is refused. Real routes (createApp), real Postgres, FakeStripe; orders and subscriptions come from real checkouts and webhooks.
// The last suite runs the portal as a NOSUPERUSER NOBYPASSRLS role with tenant RLS forced, two shops in one database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, levelOf, seedShop, setTestOnHand } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { customerAccountSettings, customerAddresses, customerConsents, customers, orders, products, sellingPlans, shopSettingsRows, subscriptionContracts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { World } from "../subscriptions/test-support.ts";
import { redactCustomer } from "./privacy.ts";
import { recordSmsConsentIn } from "./sms-consent.ts";
import { postEntryIn } from "./store-credit.ts";
import { customerApp, form, hidden } from "./test-support.ts";

const SAME_SITE = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
type App = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };
type Mail = { codeFor: (to: string) => string };

/** The portal's sign-in for `email` at `orgId`: the email form, the code it mailed, and the session cookie the code step sets. */
async function portalSignIn(app: App, mailbox: Mail, orgId: string, email: string) {
  const login = await app.request(`/account/login?orgId=${orgId}`);
  assert.equal(login.status, 200, (await login.clone().text()).slice(0, 300));
  const codePage = await app.request("/account/login/email", { method: "POST", headers: SAME_SITE, body: form({ ctx: hidden(await login.text(), "ctx"), email }) });
  const codeHtml = await codePage.text();
  assert.equal(codePage.status, 200, codeHtml.slice(0, 300));
  const done = await app.request("/account/login/code", { method: "POST", headers: SAME_SITE, body: form({ ctx: hidden(codeHtml, "ctx"), code: mailbox.codeFor(email) }) });
  assert.equal(done.status, 303);
  assert.equal(done.headers.get("location"), "/account");
  const setCookie = done.headers.get("set-cookie") ?? "";
  const cookie = /archway_account=[^;]+/.exec(setCookie)?.[0];
  assert.ok(cookie, "the code step sets the session cookie");
  return { cookie, setCookie };
}

describe("hosted account portal", () => {
  let w: World;
  let weekly: string;
  let restoreLog: () => void;
  let n = 0;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("acctportal", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  /** A real checkout for `email`: one A at the one-time price and two B on the weekly plan. Returns the order and the contract it started. */
  const buy = async (email: string) => {
    const sub = `sub_portal_${++n}`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 2, plan: weekly }], email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription: sub, invoice: `in_${sub}` }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: sub }))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, sub));
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, contract.originOrderId!)));
    return { order, contract };
  };
  const signIn = (email: string) => portalSignIn(w.app, w.c.mailbox, w.shop.orgId, email);
  const get = (path: string, cookie: string) => w.app.request(path, { headers: { cookie } });
  const post = (path: string, cookie: string, fields: Record<string, string> = {}, headers: Record<string, string> = SAME_SITE) =>
    w.app.request(path, { method: "POST", headers: { ...headers, cookie }, body: form(fields) });
  const customerOf = async (email: string) => (await w.t.db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.email, email))))[0];

  test("the emailed code signs in, sets a locked-down cookie, and the overview shows orders, store credit and subscriptions", async () => {
    const email = "overview@example.com";
    const { order } = await buy(email);
    const { cookie, setCookie } = await signIn(email);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Path=\/account/i);
    const customer = await customerOf(email);
    await withTx(w.t.db, (tx) => postEntryIn(tx, w.shop.orgId, customer.id, "credit", { creditAmount: { amount: "25.00", currencyCode: "CAD" } }, crypto.randomUUID()), { orgId: w.shop.orgId });

    const res = await get("/account", cookie);
    const html = await res.text();
    assert.equal(res.status, 200, html.slice(0, 300));
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), csp);
    assert.ok(!html.includes("<script"), "no script on the page");
    assert.ok(html.includes(email));
    assert.ok(html.includes(`/account/orders/${order.number}`), "the order is listed and linked");
    assert.match(html, /data-testid="store-credit"[\s\S]*25\.00/);
    assert.match(html, /1 active/);

    const credit = await (await get("/account/store-credit", cookie)).text();
    assert.match(credit, /Available.*CA\$25\.00/);
    assert.match(credit, /<td>\s*Store credit added<\/td>/);

    const anonymous = await w.app.request(`/account?orgId=${w.shop.orgId}`);
    assert.equal(anonymous.status, 303, "no cookie is sent to sign in");
    assert.match(anonymous.headers.get("location") ?? "", /^\/account\/login/);

    const out = await post("/account/logout", cookie);
    assert.equal(out.status, 303);
    assert.equal((await get("/account", cookie)).status, 303, "the cookie no longer works after sign-out");
  });

  test("a wrong code is refused and sets no cookie", async () => {
    const email = "wrongcode@example.com";
    const login = await w.app.request(`/account/login?orgId=${w.shop.orgId}`);
    const codePage = await (await w.app.request("/account/login/email", { method: "POST", headers: SAME_SITE, body: form({ ctx: hidden(await login.text(), "ctx"), email }) })).text();
    const right = w.c.mailbox.codeFor(email);
    const res = await w.app.request("/account/login/code", { method: "POST", headers: SAME_SITE, body: form({ ctx: hidden(codePage, "ctx"), code: right === "000000" ? "111111" : "000000" }) });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("set-cookie"), null);
  });

  test("order detail shows lines, totals, receipt and return links; buy again makes a cart, leaves out a sold-out item, and refuses when nothing is left", async () => {
    const email = "reorder@example.com";
    const { order } = await buy(email);
    const { cookie } = await signIn(email);
    const res = await get(`/account/orders/${order.number}`, cookie);
    const html = await res.text();
    assert.equal(res.status, 200, html.slice(0, 300));
    assert.match(html, /data-testid="lines"[\s\S]*<span class="muted">Small<\/span>/);
    assert.match(html, /data-testid="lines"[\s\S]*<span class="muted">Large<\/span>/);
    assert.match(html, /data-testid="totals"[\s\S]*Subtotal[\s\S]*Total/);
    assert.match(html, /href="[^"]*\/receipt\?[^"]*" data-testid="receipt-link"/);
    assert.match(html, /href="[^"]*\/return\?[^"]*" data-testid="return-link"/);

    const again = await post(`/account/orders/${order.number}/reorder`, cookie);
    assert.equal(again.status, 303);
    const checkout = again.headers.get("location") ?? "";
    assert.match(checkout, /^\/checkouts\/[^?]+\?key=/);
    const opened = await withOrg(w.shop.orgId, () => w.app.request(checkout));
    assert.ok(opened.status === 200 || opened.status === 303, `the checkout opens: ${opened.status}`);

    const held = await levelOf(w.t.db, w.shop.orgId, w.shop.A.id);
    await setTestOnHand(w.t.db, w.shop.orgId, w.shop.A.id, w.shop.locationId, held.committed + held.reserved);
    const partial = await post(`/account/orders/${order.number}/reorder`, cookie);
    const partialHtml = await partial.text();
    assert.equal(partial.status, 200, partialHtml.slice(0, 300));
    assert.match(partialHtml, /data-testid="skipped"[\s\S]*Small/);
    assert.match(partialHtml, /href="\/checkouts\/[^"]+" data-testid="checkout-link"/);
    await setTestOnHand(w.t.db, w.shop.orgId, w.shop.A.id, w.shop.locationId, 1000);

    await w.t.db.update(products).set({ status: "archived" }).where(and(eq(products.orgId, w.shop.orgId), eq(products.id, w.product.id)));
    try {
      const none = await post(`/account/orders/${order.number}/reorder`, cookie);
      assert.equal(none.status, 409);
      assert.match(await none.text(), /None of the items in this order are available/);
    } finally {
      await w.t.db.update(products).set({ status: "active" }).where(and(eq(products.orgId, w.shop.orgId), eq(products.id, w.product.id)));
    }

    const other = await signIn("someone-else@example.com");
    assert.equal((await get(`/account/orders/${order.number}`, other.cookie)).status, 404, "another customer's order is not found");
    assert.equal((await post(`/account/orders/${order.number}/reorder`, other.cookie)).status, 404);
  });

  test("addresses: add, edit, make default and delete; a bad address is shown back with its errors; another customer's address is not found", async () => {
    const email = "addresses@example.com";
    const { cookie } = await signIn(email);
    const customer = await customerOf(email);
    const address = { firstName: "Ada", lastName: "Lovelace", address1: "1 Main St", city: "Toronto", zoneCode: "ON", zip: "M5V 2T6", countryCode: "CA" };
    assert.equal((await post("/account/addresses", cookie, { ...address, default: "on" })).status, 303);
    assert.equal((await post("/account/addresses", cookie, { ...address, address1: "2 Side St" })).status, 303);
    const rows = async () => w.t.db.select().from(customerAddresses).where(and(eq(customerAddresses.orgId, w.shop.orgId), eq(customerAddresses.customerId, customer.id)));
    let saved = await rows();
    assert.equal(saved.length, 2);
    const first = saved.find((a) => a.address1 === "1 Main St")!;
    const second = saved.find((a) => a.address1 === "2 Side St")!;
    const list = await (await get("/account/addresses", cookie)).text();
    assert.ok(list.includes("1 Main St") && list.includes("2 Side St"));

    assert.equal((await post(`/account/addresses/${second.legacyId}/update`, cookie, { ...address, address1: "3 New St" })).status, 303);
    assert.equal((await post(`/account/addresses/${second.legacyId}/default`, cookie)).status, 303);
    saved = await rows();
    assert.equal(saved.find((a) => a.id === second.id)!.address1, "3 New St");
    assert.deepEqual(saved.filter((a) => a.isDefault).map((a) => a.id), [second.id]);
    assert.equal((await post(`/account/addresses/${first.legacyId}/delete`, cookie)).status, 303);
    assert.deepEqual((await rows()).map((a) => a.id), [second.id]);

    const bad = await post("/account/addresses", cookie, { ...address, countryCode: "ZZ" });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /role="alert"/);

    const other = await signIn("address-thief@example.com");
    assert.equal((await post(`/account/addresses/${second.legacyId}/delete`, other.cookie)).status, 404);
    assert.equal((await post(`/account/addresses/${second.legacyId}/update`, other.cookie, { ...address, address1: "stolen" })).status, 404);
    assert.equal((await rows()).length, 1, "the owner's address is untouched");
  });

  test("profile: names, phone and email marketing are saved; a bad phone is refused", async () => {
    const email = "profile@example.com";
    const { cookie } = await signIn(email);
    const saved = await post("/account/profile", cookie, { firstName: "Grace", lastName: "Hopper", phone: "+1 416 555 0123", acceptsMarketing: "on" });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.get("location"), "/account/profile?saved=1");
    let customer = await customerOf(email);
    assert.equal(customer.firstName, "Grace");
    assert.equal(customer.lastName, "Hopper");
    assert.equal(customer.phone, "+14165550123");
    assert.equal(customer.acceptsMarketing, true);
    assert.match(await (await get("/account/profile?saved=1", cookie)).text(), /Your profile was saved/);

    assert.equal((await post("/account/profile", cookie, { firstName: "Grace", lastName: "Hopper", phone: "" })).status, 303);
    customer = await customerOf(email);
    assert.equal(customer.acceptsMarketing, false, "an unticked box unsubscribes");
    assert.equal(customer.phone, null);

    const bad = await post("/account/profile", cookie, { firstName: "Grace", lastName: "Hopper", phone: "not a phone" });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /Phone is invalid/);
  });

  test("profile: a new or cleared phone ends SMS marketing consent, and customers/update carries the ended state", async () => {
    const email = "sms-phone@example.com";
    const { cookie } = await signIn(email);
    assert.equal((await post("/account/profile", cookie, { firstName: "Ada", phone: "+1 416 555 0100" })).status, 303);
    const { id } = await customerOf(email);
    const subscribe = () => withTx(w.t.db, (tx) => recordSmsConsentIn(tx, w.shop.orgId, id, { state: "SUBSCRIBED", optInLevel: "SINGLE_OPT_IN", consentUpdatedAt: undefined }, "admin", new Date()), { orgId: w.shop.orgId });
    const smsHistory = () => w.t.db.select().from(customerConsents).where(and(eq(customerConsents.orgId, w.shop.orgId), eq(customerConsents.customerId, id), eq(customerConsents.channel, "sms")));
    const lastUpdate = async () => {
      const { rows } = await w.t.pool.query(
        "select payload from base.cm__outbox where org_id = $1 and topic = 'customers/update' and payload ->> 'email' = $2 order by id desc limit 1", [w.shop.orgId, email]);
      return rows[0].payload;
    };

    for (const [phone, expected] of [["+1 416 555 0199", "+14165550199"], ["", null]] as const) {
      await subscribe();
      assert.equal((await customerOf(email)).smsMarketingState, "subscribed");
      const before = (await smsHistory()).length;
      assert.equal((await post("/account/profile", cookie, { firstName: "Ada", phone })).status, 303);
      const customer = await customerOf(email);
      assert.equal(customer.phone, expected);
      assert.equal(customer.smsMarketingState, "unsubscribed", `consent ends when the phone becomes ${expected}`);
      assert.equal(customer.smsConsentSource, "account");
      const history = await smsHistory();
      assert.equal(history.length, before + 1, "one new sms consent history row");
      assert.ok(history.some((r) => r.state === "unsubscribed" && r.source === "account"));
      const payload = await lastUpdate();
      assert.equal(payload.phone, expected);
      assert.equal(payload.sms_marketing_consent.state, "UNSUBSCRIBED", "customers/update carries the ended consent");
    }

    const before = (await smsHistory()).length;
    assert.equal((await post("/account/profile", cookie, { firstName: "Ada Lovelace", phone: "" })).status, 303);
    assert.equal((await smsHistory()).length, before, "a name change with the same phone writes no consent row");
  });

  test("subscriptions: the owner pauses, resumes and skips; another customer's subscription is not found and stays as it was", async () => {
    const email = "subscriber@example.com";
    const { contract } = await buy(email);
    const { cookie } = await signIn(email);
    const status = async () => (await w.t.db.select({ status: subscriptionContracts.status }).from(subscriptionContracts).where(eq(subscriptionContracts.id, contract.id)))[0].status;
    const page = await (await get("/account/subscriptions", cookie)).text();
    assert.ok(page.includes(`data-subscription="${contract.legacyId}"`));
    assert.match(page, /Next charge/);

    const other = await signIn("intruder@example.com");
    for (const action of ["pause", "skip", "resume"]) {
      assert.equal((await post(`/account/subscriptions/${contract.legacyId}/${action}`, other.cookie)).status, 404, action);
    }
    assert.equal(await status(), "active", "the intruder changed nothing");

    const pause = await post(`/account/subscriptions/${contract.legacyId}/pause`, cookie);
    assert.equal(pause.status, 303, await pause.clone().text());
    assert.equal(await status(), "paused");
    const resume = await post(`/account/subscriptions/${contract.legacyId}/resume`, cookie);
    assert.equal(resume.status, 303, await resume.clone().text());
    assert.equal(await status(), "active");
    const skip = await post(`/account/subscriptions/${contract.legacyId}/skip`, cookie);
    assert.equal(skip.status, 303, await skip.clone().text());
    const { rows } = await w.t.pool.query("select count(*)::int as n from base.cm__subscription_skips where contract_id = $1", [contract.id]);
    assert.equal(rows[0].n, 1, "the next delivery is skipped");
  });

  test("subscriptions.portalUrl delegates /account/subscriptions to the external portal and blocks local mutations with 409", async () => {
    const email = "delegated-sub@example.com";
    const { contract } = await buy(email);
    const { cookie } = await signIn(email);
    const other = await signIn("delegated-intruder@example.com");
    const portalUrl = "https://subs.example.com/portal?shop=demo";
    const status = async () => (await w.t.db.select({ status: subscriptionContracts.status }).from(subscriptionContracts).where(eq(subscriptionContracts.id, contract.id)))[0].status;

    await w.t.db.insert(shopSettingsRows).values({ orgId: w.shop.orgId, settings: { "subscriptions.portalUrl": portalUrl } })
      .onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings: { "subscriptions.portalUrl": portalUrl } } });
    try {
      const res = await get("/account/subscriptions", cookie);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /data-testid="external-subscription-portal"/);
      assert.ok(html.includes(`href="${portalUrl}"`), "handoff link points to the configured external portal");
      assert.match(html, /rel="noopener noreferrer"[^>]*>Manage subscriptions<\/a>/);
      assert.ok(html.includes(`data-subscription="${contract.legacyId}"`), "existing contracts remain visible read-only");
      assert.ok(!html.includes(`/account/subscriptions/${contract.legacyId}/pause`), "local pause button omitted");
      assert.ok(!html.includes(`/account/subscriptions/${contract.legacyId}/skip`), "local skip button omitted");
      assert.ok(!html.includes(`/account/subscriptions/${contract.legacyId}/resume`), "local resume button omitted");

      // Local mutations return 409 for the owner and never mutate the contract.
      for (const action of ["pause", "skip", "resume"]) {
        const blocked = await post(`/account/subscriptions/${contract.legacyId}/${action}`, cookie);
        assert.equal(blocked.status, 409, action);
        assert.equal((await post(`/account/subscriptions/${contract.legacyId}/${action}`, other.cookie)).status, 404, `intruder ${action}`);
      }
      assert.equal(await status(), "active");
    } finally {
      await w.t.db.delete(shopSettingsRows).where(eq(shopSettingsRows.orgId, w.shop.orgId));
    }

    // Clearing subscriptions.portalUrl restores the built-in self-service portal.
    const restored = await (await get("/account/subscriptions", cookie)).text();
    assert.ok(!restored.includes('data-testid="external-subscription-portal"'));
    assert.ok(restored.includes(`/account/subscriptions/${contract.legacyId}/pause`));
  });

  test("a form posted from another site is refused before anything changes", async () => {
    const email = "csrf@example.com";
    const { contract } = await buy(email);
    const { cookie } = await signIn(email);
    const foreign = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site", origin: "https://evil.test" };
    assert.equal((await post(`/account/subscriptions/${contract.legacyId}/pause`, cookie, {}, foreign)).status, 403);
    assert.equal((await post("/account/profile", cookie, { firstName: "Mallory" }, foreign)).status, 403);
    assert.equal((await post("/account/logout", cookie, {}, foreign)).status, 403);
    const noFetchSite = { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.test" };
    assert.equal((await post("/account/profile", cookie, { firstName: "Mallory" }, noFetchSite)).status, 403);
    const bare = { "content-type": "application/x-www-form-urlencoded" };
    assert.equal((await post("/account/profile", cookie, { firstName: "Mallory" }, bare)).status, 403, "no Origin, Sec-Fetch-Site or Referer fails closed");
    assert.equal((await post(`/account/subscriptions/${contract.legacyId}/pause`, cookie, {}, bare)).status, 403);
    assert.equal((await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, contract.id)))[0].status, "active");
    assert.notEqual((await customerOf(email)).firstName, "Mallory");
    assert.equal((await get("/account", cookie)).status, 200, "the session survived the refused sign-out");
  });

  test("an erased customer's session ends at once", async () => {
    const email = "erased@example.com";
    const { cookie } = await signIn(email);
    assert.equal((await get("/account", cookie)).status, 200);
    const customer = await customerOf(email);
    await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, customer.id, { by: "test", reason: "test" }, true, new Date()), { orgId: w.shop.orgId });
    const res = await get("/account", cookie);
    assert.equal(res.status, 303);
    assert.match(res.headers.get("location") ?? "", /^\/account\/login/);
    assert.equal((await post("/account/profile", cookie, { firstName: "Back" })).status, 401);
  });

  test("names from the database are escaped on every page", async () => {
    const email = "xss@example.com";
    const payload = `<script>alert("x")</script><img src=x onerror=alert(1)>`;
    const title = (value: string) => w.t.db.update(products).set({ title: value }).where(and(eq(products.orgId, w.shop.orgId), eq(products.id, w.product.id)));
    await title(payload);
    const { order } = await buy(email).finally(() => title("Tee"));
    const { cookie } = await signIn(email);
    const customer = await customerOf(email);
    await w.t.db.update(customers).set({ firstName: payload }).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, customer.id)));
    for (const path of ["/account", `/account/orders/${order.number}`, "/account/profile"]) {
      const html = await (await get(path, cookie)).text();
      assert.ok(!html.includes("<script>alert"), path);
      assert.ok(!html.includes("<img src=x"), path);
      assert.ok(html.includes("&lt;script&gt;alert"), `${path} shows the name as text`);
    }
  });

  test("a shop with customer accounts turned off answers 404", async () => {
    await w.t.db.insert(customerAccountSettings).values({ orgId: w.shop.orgId, accounts: "DISABLED" })
      .onConflictDoUpdate({ target: customerAccountSettings.orgId, set: { accounts: "DISABLED" } });
    try {
      const res = await w.app.request(`/account/login?orgId=${w.shop.orgId}`);
      assert.equal(res.status, 404);
      assert.match(await res.text(), /Accounts are turned off/);
    } finally {
      await w.t.db.update(customerAccountSettings).set({ accounts: "OPTIONAL" }).where(eq(customerAccountSettings.orgId, w.shop.orgId));
    }
  });
});

describe("hosted account portal under forced tenant RLS, two shops in one database", () => {
  test("shop A's session cookie is refused at shop B, and each shop's own sign-in works as the restricted role", async (t) => {
    const restoreLog = setLogSink(() => {});
    t.after(restoreLog);
    const { admin, app: { db } } = await restrictedTestDatabase(t, "acctportal_rls");
    await admin.pool.query(readFileSync(new URL("../../db/activation/tenant_rls.sql", import.meta.url), "utf8"));
    const shopA = await seedShop(admin.db);
    const shopB = await seedShop(admin.db);
    const c = customerApp(db, new FakeStripe());

    const a = await portalSignIn(c.app, c.mailbox, shopA.orgId, "both@example.com");
    const b = await portalSignIn(c.app, c.mailbox, shopB.orgId, "both@example.com");
    const page = (orgId: string, cookie: string) => c.app.request(`/account?orgId=${orgId}`, { headers: { cookie } });

    assert.equal((await page(shopA.orgId, a.cookie)).status, 200);
    assert.equal((await page(shopB.orgId, b.cookie)).status, 200);
    const crossed = await page(shopB.orgId, a.cookie);
    assert.equal(crossed.status, 303, "shop A's cookie does not open shop B's portal");
    assert.match(crossed.headers.get("location") ?? "", new RegExp(`^/account/login\\?orgId=${shopB.orgId}$`));
    assert.equal((await c.app.request(`/account/profile?orgId=${shopB.orgId}`, { method: "POST", headers: { ...SAME_SITE, cookie: a.cookie }, body: form({ firstName: "X" }) })).status, 401);

    const { rows } = await admin.pool.query("select org_id from base.cm__customers where email = 'both@example.com' order by org_id");
    assert.deepEqual(rows.map((r) => r.org_id).sort(), [shopA.orgId, shopB.orgId].sort(), "one customer in each shop, each made by its own sign-in");
  });
});
