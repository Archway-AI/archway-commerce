// The packing slip: the shop's Liquid template, the location's address, one page for many orders, and what a template cannot do.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN, orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { checkTemplate, DEFAULT_TEMPLATE, engine, renderSlips } from "./packing-slip.ts";

describe("template engine limits", () => {
  test("output is escaped: markup in data does not become markup", async () => {
    assert.equal(await engine.parseAndRender("{{ note }}", { note: "<script>alert(1)</script>" }), "&lt;script&gt;alert(1)&lt;/script&gt;");
  });
  test("a template cannot read a file, and a runaway loop is stopped", async () => {
    await assert.rejects(engine.parseAndRender(`{% include "/etc/passwd" %}`, {}), /disabled/i);
    await assert.rejects(engine.parseAndRender(`{% render "../../.env" %}`, {}), /disabled/i);
    await assert.rejects(engine.parseAndRender(`{% layout "base" %}`, {}), /disabled/i);
    await assert.rejects(engine.parseAndRender("{% for i in (1..100000000) %}x{% endfor %}", {}));
  });
  test("checkTemplate rejects disabled tags, step-limit loops, and output-size bombs", async () => {
    await assert.rejects(checkTemplate(`{% include "a" %}`), /disabled/i);
    await assert.rejects(checkTemplate(`{% render "a" %}`), /disabled/i);
    await assert.rejects(checkTemplate(`{% layout "a" %}`), /disabled/i);
    await assert.rejects(
      checkTemplate("{% for i in (1..500) %}{% for j in (1..500) %}a{% endfor %}{% endfor %}", { templateLimit: 100 }),
      /step limit/i,
    );
    await assert.rejects(
      checkTemplate("{% assign s = '0123456789abcdef' %}{% for i in (1..100) %}{{ s }}{% endfor %}", { maxSlipOutputBytes: 256 }),
      /exceeds 256 bytes/i,
    );
  });
  test("prototype properties are not reachable", async () => {
    assert.equal(await engine.parseAndRender("[{{ s.constructor }}][{{ o.toString }}][{{ o.hasOwnProperty }}]", { s: "abc", o: {} }), "[][][]");
  });
  test("the built-in template renders, and a broken one is refused with the reason", async () => {
    await checkTemplate(DEFAULT_TEMPLATE);
    await assert.rejects(checkTemplate("{% if %}"), /does not render/);
    await assert.rejects(checkTemplate("{{ x | nosuchfilter }}"), /does not render/);
  });
});

describe("packing slips through the admin API", () => {
  let w: OrderWorld;
  let first: string;
  let second: string;
  before(async () => {
    w = await orderWorld("pks");
    first = (await w.t.pool.query("select id from base.cm__locations where org_id = $1 and is_default", [w.shop.orgId])).rows[0].id;
    await w.t.pool.query(`update base.cm__locations set name = 'Main warehouse', address = '{"address1":"2 Dock Rd","city":"Toronto","provinceCode":"ON","zip":"M5V 2T6","countryCode":"CA"}' where org_id = $1 and id = $2`, [w.shop.orgId, first]);
    await w.t.pool.query("update base.cm__shops set brand_logo_url = '/media/' || org_id || '/0197a000-0000-7000-8000-0000000000aa.png', contact_email = 'help@shop.example' where org_id = $1", [w.shop.orgId]);
    second = crypto.randomUUID();
    await w.t.pool.query(`insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority, address) values ($1, $2, 'Downtown store', false, 100, '{"address1":"9 King St","city":"Toronto","countryCode":"CA"}')`, [w.shop.orgId, second]);
    for (const v of [w.shop.A, w.shop.B]) {
      await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [w.shop.orgId, v.id, second]);
      await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, v.id, second]);
    }
  });
  after(async () => { await w.done(); });

  const getHtml = async (path: string, token: string | null = ADMIN_TOKEN) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.status, type: res.headers.get("content-type") ?? "", csp: res.headers.get("content-security-policy") ?? "", text: await res.text() };
  };
  const html = (path: string) => getHtml(path);

  test("the built-in template carries the shop's branding, the location's address, the address and the items", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const res = await html(`/orders/${order.number}/packing-slip.html`);
    assert.equal(res.status, 200);
    assert.match(res.type, /text\/html/);
    assert.match(res.csp, /default-src 'none'/);
    assert.doesNotMatch(res.csp, /script-src|unsafe-eval/);
    for (const part of [`/media/${w.shop.orgId}/0197a000-0000-7000-8000-0000000000aa.png`, "Main warehouse", "2 Dock Rd", `#${order.number}`, "Ada Lovelace", "1 Main St", "Toronto ON M5V 1A1", "help@shop.example"]) assert.ok(res.text.includes(part), `slip shows ${part}`);
    assert.doesNotMatch(res.text, /Delivery instructions\.|Order note\./, "an empty note or instruction is not printed (an empty string is not blank-false in Liquid)");
    assert.match(res.text, /<td class="qty">2<\/td>/);
  });

  test("a shop's own template replaces it, is checked when saved, and can be reset", async () => {
    assert.equal((await w.ok("GET", "/packing-slip-template", undefined)).template.isDefault, true);
    const bad = await w.admin("PUT", "/packing-slip-template", { body: "{% if %}" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.userErrors[0].field[0], "body");
    const saved = await w.ok("PUT", "/packing-slip-template", { body: `<div>{{ shop.name }} / {{ location.name }} / {% for l in line_items %}{{ l.quantity }}x {{ l.title }};{% endfor %}</div>` });
    assert.equal(saved.template.isDefault, false);
    assert.equal(saved.template.version, 1);
    assert.equal((await w.admin("PUT", "/packing-slip-template", { body: "<p>x</p>", expectedVersion: 7 })).status, 409);
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
    const res = await html(`/orders/${order.number}/packing-slip.html`);
    assert.match(res.text, /<div>[^<]*\/ Main warehouse \/ 3x /);
    assert.ok((await w.events("packing_slip_template/update")).length >= 1);
    await w.ok("DELETE", "/packing-slip-template", undefined);
    assert.equal((await w.ok("GET", "/packing-slip-template", undefined)).template.isDefault, true);
  });

  test("a template cannot add markup through the data: an order note is escaped", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.t.pool.query("update base.cm__orders set note = $2 where org_id = $1 and id = $3", [w.shop.orgId, `<img src=x onerror="alert(1)">`, order.id]);
    const res = await html(`/orders/${order.number}/packing-slip.html`);
    assert.ok(!res.text.includes(`<img src=x`), "the note is not markup");
    assert.ok(res.text.includes("&lt;img src=x"));
  });

  test("bulk print: one page, one slip per order and location; an order with nothing left is named", async () => {
    const a = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const b = await w.place([{ variant: w.shop.B, quantity: 1 }, { variant: w.shop.A, quantity: 1 }]);
    const shipped = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${shipped.number}/fulfillments`, {}, 201);
    const [fo] = ((await w.admin("GET", `/orders/${b.number}/fulfillment-orders`)).json.fulfillmentOrders as any[]);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, fulfillmentOrderLineItems: [{ id: fo.lineItems[0].orderLineId, quantity: 1 }], force: true });
    const res = await html(`/packing-slips/print?orders=${a.number},${b.number},${shipped.number}`);
    assert.equal(res.status, 200);
    assert.equal((res.text.match(/<!doctype html>/g) ?? []).length, 1, "one page");
    assert.equal((res.text.match(/class="slip"/g) ?? []).length, 3, "a: one, b: two locations");
    assert.ok(res.text.includes("Downtown store") && res.text.includes("9 King St"));
    assert.ok(res.text.includes(`Order #${shipped.number}: nothing left to pack.`));
    assert.equal((await html(`/packing-slips/print`)).status, 400);
    assert.equal((await html(`/packing-slips/print?orders=99999999`)).status, 404);
    assert.equal((await html(`/packing-slips/print?orders=${Array.from({ length: 101 }, (_, i) => 1000 + i).join(",")}`)).status, 400);
  });

  test("a held order prints a banner; a local delivery slip shows the delivery instructions; a stranger gets no slip", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const [fo] = ((await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders as any[]);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "AWAITING_PAYMENT" });
    assert.match((await html(`/orders/${order.number}/packing-slip.html`)).text, /On hold\. Do not ship yet\./);
    await w.t.pool.query("update base.cm__fulfillment_orders set delivery_method = 'LOCAL' where org_id = $1 and id = $2", [w.shop.orgId, fo.id]);
    await w.ok("PUT", `/locations/${first}/local-delivery`, { enabled: true, instructions: "Ring the bell twice" });
    assert.match((await html(`/orders/${order.number}/packing-slip.html`)).text, /Ring the bell twice/);
    assert.equal((await getHtml(`/orders/${order.number}/packing-slip.html`, null)).status, 401);
    assert.equal((await getHtml(`/orders/${order.number}/packing-slip.html`, "wrong-token")).status, 401);
  });

  test("renderSlips enforces cumulative output byte cap and cumulative wall-clock budget across multiple orders", async () => {
    const a = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const b = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("PUT", "/packing-slip-template", { body: "<p>{{ order.name }} {{ 'x' | append: 'yyyyyyyyyyyyyyyyyyyyyyyyyyyyyy' }}</p>" });
    try {
      const single = await renderSlips(w.db, w.shop.orgId, [String(a.number)]);
      assert.equal(single.slips, 1);

      await assert.rejects(
        renderSlips(w.db, w.shop.orgId, [String(a.number), String(b.number)], null, [], { maxTotalOutputBytes: 60 }),
        /exceeds/i,
      );

      await assert.rejects(
        renderSlips(w.db, w.shop.orgId, [String(a.number), String(b.number)], null, [], { maxBatchRenderMs: 0.0001 }),
        /time budget/i,
      );
    } finally {
      await w.ok("DELETE", "/packing-slip-template", undefined);
    }
  });
});
