import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "./test-support.ts";
import { and, eq } from "drizzle-orm";
import { orders } from "../db/schema.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import { SECRET } from "../customer/test-support.ts";
import { createSession } from "../checkout/core.ts";
import { deliver, newCart, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { loadShopSettings, withShopSettings } from "../shop/settings.ts";
import { MAX_INVOICES } from "./invoice.ts";

describe("admin invoices", () => {
  let w: OrderWorld;
  let id: string;
  let number: number;
  let second: number;
  before(async () => {
    w = await orderWorld("invoice");
    ({ id, number } = await w.place([{ variant: w.shop.B, quantity: 2 }], { email: "receipt@example.com" }));
    second = (await w.place([{ variant: w.shop.A, quantity: 1 }])).number;
    await w.t.pool.query(`update base.cm__shops set brand_logo_url = '/media/' || org_id || '/0197a000-0000-7000-8000-0000000000aa.png',
      name = '<script>bad()</script>A&B', contact_email = 'help@example.com', address = '{"company":"Shop & Co","address1":"1 Dock Rd"}' where org_id = $1`, [w.shop.orgId]);
  });
  after(async () => { await w.done(); });
  const get = (ref: string | number, query = "", key = ADMIN_TOKEN) => w.app.request(
    `/admin/v1/orgs/${w.shop.orgId}/orders/${ref}/invoice${query}`, { headers: { authorization: `Bearer ${key}` } });

  test("print HTML escapes text and limits images to the shop", async () => {
    const res = await get(number);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /text\/html/);
    assert.match(res.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.text();
    for (const value of [`INV-#${number}`, "Shop &amp; Co", "help@example.com", "1 Dock Rd", "receipt@example.com",
      "Ada Lovelace", "A&amp;B", "&lt;script&gt;", "@media print", `/media/${w.shop.orgId}/`, "Captured", "Net paid", "stripe"]) {
      assert.ok(body.includes(value), value);
    }
    assert.doesNotMatch(body, /<script|cs_test_|pi_test_|ch_test_/);
    await w.t.pool.query("update base.cm__shops set brand_logo_url = 'https://other.example/logo.png' where org_id = $1", [w.shop.orgId]);
    assert.doesNotMatch(await (await get(id)).text(), /<img|other\.example/);
  });

  test("a positive tip prints once in HTML and PDF and zero tips leave no row", async () => {
    assert.doesNotMatch(await (await get(id)).text(), /<td>Tip<\/td>/);
    const { orgId } = w.shop;
    const settings = await loadShopSettings(w.db, orgId);
    const enabled = { ...settings, checkout: { ...settings.checkout, tippingEnabled: true } };
    const cart = await newCart(w.shop, [{ variant: w.shop.B, quantity: 2 }]);
    const result = await withOrg(orgId, () => withShopSettings(orgId, enabled, () =>
      createSession(w.db, w.checkout, { token: cart.token, key: cart.key, tip: { bps: 1000 } })));
    assert.equal(result.kind, "payment");
    assert.equal(result.checkout.totalMinor, 2700n);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: result.checkout.checkoutId, orgId, sessionId: result.sessionId, amountTotal: 2700, paymentIntent: "pi_test_invoice_tip",
    }));
    assert.equal((await deliver(w.app, orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, result.checkout.checkoutId)));
    const { invoice } = await w.ok("GET", `/orders/${order.id}/invoice?format=json`, undefined);
    assert.equal(invoice.tipMinor, "200");
    const receipt = orderStatusLink("", SECRET, order, w.c.deps.now()).replace("?", "/receipt?");
    for (const response of [await get(order.id), await w.app.request(receipt)]) {
      assert.equal(response.status, 200);
      assert.equal((await response.text()).match(/<td>Tip<\/td><td>2\.00<\/td>/g)?.length, 1);
    }
    const pdf = await (await get(order.id, "?format=pdf")).text();
    for (const line of ["Tip    2.00", "Total    27.00", "Net paid    27.00"]) {
      assert.equal(pdf.split(`<${Buffer.from(line).toString("hex")}> Tj`).length, 2, line);
    }
  });

  test("the receipt uses exact minor units and includes no processor identifiers", async () => {
    await w.ok("POST", `/orders/${number}/refunds`, { amountMinor: 100, reason: "adjustment" }, 201);
    const { invoice } = await w.ok("GET", `/orders/${id}/invoice?format=json`, undefined);
    const [line] = invoice.lines;
    assert.equal(line.totalMinor, String(BigInt(line.unitPriceMinor) * 2n - BigInt(line.discountMinor)));
    assert.equal(invoice.refundedMinor, "100");
    assert.equal(invoice.netPaidMinor, String(BigInt(invoice.capturedMinor) - 100n));
    assert.ok(invoice.transactions.length >= 2);
    assert.deepEqual(Object.keys(invoice.transactions[0]).sort(), ["amountMinor", "createdAt", "kind", "provider", "status"]);
  });

  test("tax-inclusive prices retain the original gross amount without double counting tax", async () => {
    await w.t.pool.query("update base.cm__shops set prices_include_tax = true, tax_mode = 'stripe_tax' where org_id = $1", [w.shop.orgId]);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 136, shippingTax: 45 });
    const { invoice } = await w.ok("GET", `/orders/${order.id}/invoice?format=json`, undefined);
    assert.deepEqual([invoice.lines[0].totalMinor, invoice.subtotalMinor, invoice.shippingMinor, invoice.taxMinor, invoice.totalMinor],
      ["1000", "1000", "500", "136", "1500"]);
    assert.match(await (await get(order.id)).text(), /Included in prices/);
  });

  test("a batch starts each invoice on a fresh PDF page and fails closed on missing or excess orders", async () => {
    const res = await get(number, `?format=pdf&orders=${second}`);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    const pdf = await res.text();
    assert.match(pdf, /^%PDF-/);
    assert.match(pdf, /\/Count 2\b/);
    for (const n of [number, second]) assert.ok(pdf.includes(Buffer.from(`INV-#${n}`).toString("hex")));
    assert.equal((await get(number, "?orders=999999")).status, 404);
    assert.equal((await get(number, "?orders=" + Array(MAX_INVOICES).fill(number).join(","))).status, 400);
  });

  test("agent JSON omits personal fields and neither print format bypasses customer_pii", async () => {
    const orgId = w.shop.orgId;
    const staff = await createKey(w.t.db, { orgId, kind: "person", display: "Staff", role: "staff" });
    const agent = await createKey(w.t.db, { orgId, kind: "agent", display: "Agent", onBehalfOf: staff.id });
    const res = await get(id, "?format=json", agent.key);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.doesNotMatch(text, /receipt@example|Ada Lovelace|1 Main St|help@example/);
    assert.match(text, /netPaidMinor/);
    assert.equal((await get(id, "", agent.key)).status, 403);
    assert.equal((await get(id, "?format=pdf", agent.key)).status, 403);
    assert.equal((await get(id, "", "bad")).status, 401);
  });

  test("batched invoicesOf resolves mixed order refs in 1 cm__orders query while preserving input order and 404 semantics", async () => {
    const third = await w.place([{ variant: w.shop.A, quantity: 1 }]);
    await settleBackgroundEmails();
    const [thirdRow] = await w.db.select({ legacyId: orders.legacyId }).from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, third.id)));
    const orderSqls: string[] = [];
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = new Proxy(original, {
      apply(query, client, args) {
        const text = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
        if (/\bfrom\s+"?base"?\."?cm__orders"?\b/i.test(text)) orderSqls.push(text);
        return Reflect.apply(query, client, args);
      },
    });
    let res: Response;
    try {
      res = await get(third.id, `?format=json&orders=${number},${second},${thirdRow.legacyId.toString()}`);
    } finally {
      pg.Client.prototype.query = original;
    }
    assert.equal(res.status, 200);
    const body = (await res.json()) as { invoices: { orderNumber: number }[] };
    assert.deepEqual(body.invoices.map((i) => i.orderNumber), [third.number, number, second, third.number]);
    assert.equal(orderSqls.length, 1, `expected 1 batched cm__orders query for 4 refs, got ${orderSqls.length}: ${orderSqls.join(" | ")}`);

    assert.equal((await get(number, `?format=json&orders=${second},not-a-valid-ref`)).status, 404);
    assert.equal((await get(number, `?format=json&orders=999999,${second}`)).status, 404);
  });
});
