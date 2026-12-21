// The guest returns portal (order number and email, no sign-in) handed back a signed order status link, and that page shows the
// shipping address, the phone and the order's items. Shopify opens its order status page only from the link in the customer's own email, and
// asks for a sign-in for anything more; an order number and an email are weaker proof (both are on a packing slip). So the guest portal no
// longer gives out the link, in HTML or JSON, at lookup or after a return is submitted. A signed-in customer still gets it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, beginCheckout, deliver, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { orders } from "../db/schema.ts";
import { seedKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, SHOP_ID, customerApp, form, hidden, newClient, signIn } from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";

const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
const SIGNED_LINK = /\/orders\/status\/[0-9a-f-]{36}\/\d+\?[^"'\s]*sig=/;

describe("the guest returns portal gives out no signed order status link", () => {
  let dbCtx: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let cApp: CustomerTestApp;
  let client: Client;
  let restoreLog: () => void;
  let seq = 0;

  before(async () => {
    restoreLog = setLogSink(() => {});
    dbCtx = await testDatabase("f3guestlink");
    shop = await seedShop(dbCtx.db, { stockA: 50, stockB: 50 });
    await seedKey(dbCtx.db, shop.orgId, ADMIN_TOKEN);
    stripe = new FakeStripe();
    cApp = customerApp(dbCtx.db, stripe);
    client = await newClient(dbCtx.db, shop.orgId);
  });
  after(async () => { restoreLog(); await dbCtx.drop(); });

  async function placeOrder(email: string) {
    const i = ++seq;
    const c = await beginCheckout(cApp.app, shop, stripe, [{ variant: shop.B, quantity: 2 }], [], email);
    const pi = `pi_f3link_${i}`;
    const ev = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi, email }));
    assert.equal((await deliver(cApp.app, shop.orgId, ev)).status, 200);
    const [order] = await dbCtx.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    const { rows } = await dbCtx.pool.query<{ id: string }>("select id from base.cm__order_lines where order_id = $1", [order.id]);
    return { order, line: rows[0].id };
  }

  test("HTML lookup and HTML submit carry no signed status link", async () => {
    const { order, line } = await placeOrder("guest-html@example.com");
    const looked = await cApp.app.request(`/account/returns/lookup?orgId=${shop.orgId}`, { method: "POST", headers: FORM_HEADERS, body: form({ orderNumber: String(order.number), email: "guest-html@example.com" }) });
    assert.equal(looked.status, 200);
    const html = await looked.text();
    assert.doesNotMatch(html, SIGNED_LINK, "the lookup page links the signed status page");
    const submitted = await cApp.app.request("/account/returns/submit", {
      method: "POST", headers: FORM_HEADERS,
      body: form({ token: hidden(html, "token"), lineCount: "1", select_0: "1", lineItemId_0: line, quantity_0: "1", reason_0: "UNWANTED", resolution_0: "refund" }),
    });
    assert.equal(submitted.status, 201);
    assert.doesNotMatch(await submitted.text(), SIGNED_LINK, "the confirmation links the signed status page");
  });

  test("JSON lookup and JSON submit carry no signed status link", async () => {
    const { order, line } = await placeOrder("guest-json@example.com");
    const looked = await cApp.app.request(`/account/returns/api/lookup?orgId=${shop.orgId}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orderNumber: order.number, email: "guest-json@example.com" }) });
    assert.equal(looked.status, 200);
    const json = await looked.json() as Record<string, any>;
    assert.doesNotMatch(JSON.stringify(json), SIGNED_LINK);
    const submitted = await cApp.app.request("/account/returns/api/request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ portalToken: json.portalToken, returnLineItems: [{ lineItemId: line, quantity: 1, returnReason: "UNWANTED" }] }) });
    assert.equal(submitted.status, 201);
    assert.doesNotMatch(await submitted.text(), SIGNED_LINK);
  });

  test("a signed-in customer still gets the link", async () => {
    const { order } = await placeOrder("signed-in@example.com");
    const { tokens } = await signIn(cApp, client, "signed-in@example.com");
    const res = await cApp.app.request(`/${SHOP_ID}/account/customer/api/returns/orders/${order.number}`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
    assert.equal(res.status, 200);
    assert.match(await res.text(), SIGNED_LINK);
  });
});
