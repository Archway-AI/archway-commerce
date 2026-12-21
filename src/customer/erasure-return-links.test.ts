// What a shopper held before their erasure stops working: a returns portal token cannot open a return, and the signed order-status links are dead.
import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, beginCheckout, deliver, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { orders } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { redactCustomer } from "./privacy.ts";
import { customerApp, form, hidden, newClient } from "./test-support.ts";

test("erasure ends the returns portal tokens and the status links given out before it", async () => {
  const restoreLog = setLogSink(() => {});
  const t = await testDatabase("erasurereturnlinks");
  try {
    const shop = await seedShop(t.db, { stockB: 9 });
    const stripe = new FakeStripe();
    const c = customerApp(t.db, stripe);
    await newClient(t.db, shop.orgId);
    const email = "links@zqr-links.test";
    const started = await beginCheckout(c.app, shop, stripe, [{ variant: shop.B, quantity: 2 }], [], email);
    assert.equal((await deliver(c.app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentIntent: "pi_links", email,
    })))).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, "pi_links")));
    const [{ id: lineId }] = (await t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id])).rows;

    const lookup = { orderNumber: order.number, email };
    const api = (path: string, body: unknown) => c.app.request(`/account/returns/api/${path}?orgId=${shop.orgId}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const headers = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
    const { portalToken } = await (await api("lookup", lookup)).json() as { portalToken: string };
    const page = await (await c.app.request(`/account/returns/lookup?orgId=${shop.orgId}`, { method: "POST", headers, body: form({ orderNumber: String(order.number), email }) })).text();
    const formToken = hidden(page, "token");
    assert.ok(portalToken && formToken);

    await withTx(t.db, (tx) => redactCustomer(tx, shop.orgId, order.customerId!, { by: "mike", reason: "test" }, true, new Date()), { orgId: shop.orgId });

    const json = await api("request", { portalToken, returnLineItems: [{ lineItemId: lineId, quantity: 1, returnReason: "UNWANTED" }] });
    assert.equal(json.status, 401, await json.text());
    const html = await c.app.request("/account/returns/submit", { method: "POST", headers, body: form({ token: formToken, lineCount: "1", select_0: "1", lineItemId_0: lineId, quantity_0: "1", reason_0: "UNWANTED", resolution_0: "refund" }) });
    assert.equal(html.status, 400, await html.text());
    const [{ n }] = (await t.pool.query("select count(*)::int n from base.cm__returns where org_id = $1", [shop.orgId])).rows;
    assert.equal(n, 0);
    const [after] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
    assert.equal(after.statusLinkEpoch, order.statusLinkEpoch + 1);
  } finally {
    restoreLog();
    await t.drop();
  }
});
