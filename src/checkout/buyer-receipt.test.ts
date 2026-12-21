import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderStatusLink, STATUS_LINK_TTL_MS } from "../customer/crypto.ts";
import { SECRET } from "../customer/test-support.ts";
import { pageCsp } from "../fulfillment/packing-slip.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

describe("V-W5-INV1 signed buyer receipt", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("buyer_receipt");
    w.checkout.statusLinkSecret = SECRET;
    w.c.clock.now = Date.now();
  });
  after(async () => { await w.done(); });

  function receiptLink(html: string) {
    const match = /href="([^"]+)">Print receipt<\/a>/.exec(html);
    assert.ok(match, "print link");
    const url = new URL(match[1].replaceAll("&amp;", "&"), w.c.deps.publicUrl);
    return url.pathname + url.search;
  }

  test("status and thanks link to the same escaped, partially refunded purchase", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const other = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 100, reason: "adjustment" }, 201);
    await w.t.pool.query("update base.cm__shops set name = '<script>bad()</script>A&B' where org_id = $1", [order.orgId]);
    w.c.clock.now = Date.now();
    const status = orderStatusLink("", SECRET, order, w.c.deps.now());
    const receipt = receiptLink(await (await w.app.request(status)).text());
    assert.equal(receipt, status.replace("?", "/receipt?"));
    const thanks = `/orders/thanks?session_id=${order.stripeCheckoutSessionId}`;
    const fromThanks = receiptLink(await (await w.app.request(thanks)).text());
    const res = await w.app.request(receipt + `&orders=${other.number}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-security-policy"), pageCsp());
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const body = await res.text();
    w.c.clock.now = Date.now();
    assert.equal(await (await w.app.request(fromThanks)).text(), body);
    assert.match(body, /&lt;script&gt;bad\(\)&lt;\/script&gt;A&amp;B/);
    assert.doesNotMatch(body, /<script|cs_test_|pi_test_|ch_test_|@example\.com|<td>Tip<\/td>/);
    assert.ok(body.includes(`INV-#${order.number}`));
    assert.ok(!body.includes(`INV-#${other.number}`));
    for (const [label, amount] of [["Total", "25.00"], ["Captured", "25.00"], ["Refunded", "1.00"], ["Net paid", "24.00"]]) {
      assert.ok(body.includes(`<td>${label}</td><td>${amount}</td>`), label);
    }
    for (const bad of [
      receipt.split("?")[0], receipt.replace("sig=", "sig=bad"),
      receipt.replace(order.orgId, "0197a000-0000-7000-8000-0000000000aa"),
      receipt.replace(`/${order.legacyId}/`, `/${other.legacyId}/`),
      orderStatusLink("", SECRET, order, new Date(w.c.clock.now - STATUS_LINK_TTL_MS)).replace("?", "/receipt?"),
    ]) {
      const denied = await w.app.request(bad);
      assert.equal(denied.status, 404);
      assert.doesNotMatch(await denied.text(), /INV-#/);
    }
    await w.ok("POST", `/orders/${order.id}/status-links/revoke`, {});
    assert.equal((await w.app.request(receipt)).status, 404);
    assert.doesNotMatch(await (await w.app.request(thanks)).text(), /Print receipt/);
  });

  test("an otherwise valid receipt returns 404 after customer erasure", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const receipt = orderStatusLink("", SECRET, order, w.c.deps.now()).replace("?", "/receipt?");
    assert.equal((await w.app.request(receipt)).status, 200);

    // Keep the link epoch unchanged so only the customer's redaction denies access.
    await w.t.pool.query("update base.cm__customers set redacted_at = now() where org_id = $1 and id = $2", [order.orgId, order.customerId]);
    const denied = await w.app.request(receipt);
    assert.equal(denied.status, 404);
    assert.doesNotMatch(await denied.text(), /INV-#/);
  });

  test("failed receipt and status requests share one limiter", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const status = orderStatusLink("", SECRET, order, w.c.deps.now());
    const receipt = status.replace("?", "/receipt?");
    const open = (path: string) => w.app.request(path, { headers: { "x-real-ip": "192.0.2.1" } },
      { incoming: { socket: { remoteAddress: "192.0.2.1" } } });
    for (let i = 0; i < 20; i++) assert.equal((await open((i % 2 ? receipt : status).replace("sig=", "sig=x"))).status, 404);
    assert.equal((await open(status)).status, 429);
    assert.equal((await open(receipt)).status, 429);
  });
});
