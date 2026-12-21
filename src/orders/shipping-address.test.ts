// Staff change an order's shipping address before it ships (cm.order.update, REST PATCH and Admin GraphQL orderUpdate). The order's
// money stays as it was charged: no amount moves, and a move to another region says so on the order's timeline. A fully shipped or cancelled order is refused.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Db } from "../db/client.ts";
import { API_VERSION } from "../http/api-version.ts";
import { renderPayload } from "../events/shopify/render.ts";
import "../events/shopify/orders.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

type Order = { id: string; number: number };

const BAY_ST = { firstName: "Ada", lastName: "Lovelace", address1: "200 Bay St", address2: "Suite 4", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1", phone: "+14165550100" };
const VANCOUVER = { firstName: "Ada", lastName: "Lovelace", address1: "800 Robson St", city: "Vancouver", provinceCode: "BC", countryCode: "CA", zip: "V6Z 3B7" };

describe("an order's shipping address changes before it ships", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("shipaddr", { stockA: 50 }); });
  after(async () => { await w.done(); });

  /** Every money column of the order (each `*_minor`, the tax flags and the Stripe amount), as text. */
  const money = async (o: Order) => {
    const { rows: [row] } = await w.t.pool.query("select to_jsonb(o) as j from base.cm__orders o where id = $1", [o.id]);
    return Object.fromEntries(Object.entries(row.j as Record<string, unknown>).filter(([k]) => k.endsWith("_minor") || k.startsWith("tax") || k.includes("stripe_amount")));
  };
  const row = async (o: Order) => (await w.t.pool.query("select shipping_address, version, attention_reason, status, fulfillment_status from base.cm__orders where id = $1", [o.id])).rows[0];
  const comments = async (o: Order) => (await w.ok("GET", `/orders/${o.number}/comments`, undefined)).comments as { author: { name: string }; message: string }[];
  const lineOf = async (o: Order) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 order by id limit 1", [o.id])).rows[0].id as string;
  const legacy = async (o: Order) => (await w.t.pool.query("select legacy_id::text as id from base.cm__orders where id = $1", [o.id])).rows[0].id as string;
  const gql = async (query: string, variables: Json) => {
    const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return await res.json() as Json;
  };

  test("an unfulfilled order takes a new address in the same region: the money is untouched, and the change is on the timeline and in orders/updated", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const charged = await money(order);
    const before = await row(order);
    const updates = (await w.events("orders/updated")).length;

    const res = await w.ok("PATCH", `/orders/${order.number}`, { shippingAddress: BAY_ST });
    const now = await row(order);
    assert.ok(res.order.version > before.version);
    assert.deepEqual(now.shipping_address, {
      name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", company: null, address1: "200 Bay St", address2: "Suite 4", city: "Toronto",
      province: null, provinceCode: "ON", zip: "M5V 1A1", country: "Canada", countryCode: "CA", phone: "+14165550100",
    });
    assert.deepEqual(await money(order), charged, "no amount the order was charged moves");
    assert.equal(now.attention_reason, before.attention_reason);

    const updated = (await w.events("orders/updated")).slice(updates).filter((p) => p.order_number === order.number);
    assert.equal(updated.length, 1, "one orders/updated");
    assert.equal(JSON.stringify(updated[0]).includes("Bay St"), false, "the outbox payload names no address");
    const hook = await renderPayload({ db: w.t.db as Db, orgId: w.shop.orgId, topic: "orders/updated", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: await legacy(order) }) as Json;
    assert.equal(hook.shipping_address.address1, "200 Bay St", "the webhook renders the new address");

    const [entry] = await comments(order);
    assert.equal(entry.author.name, "test owner");
    assert.equal(entry.message, "Changed the shipping address.");

    // The same address again changes nothing: no event, no timeline entry.
    await w.ok("PATCH", `/orders/${order.number}`, { shippingAddress: BAY_ST });
    assert.equal((await w.events("orders/updated")).slice(updates).filter((p) => p.order_number === order.number).length, 1);
    assert.equal((await comments(order)).length, 1);
  });

  test("a move to another province says on the timeline that tax and shipping were not worked out again", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const charged = await money(order);
    await w.ok("PATCH", `/orders/${order.number}`, { shippingAddress: VANCOUVER });
    assert.equal((await row(order)).shipping_address.provinceCode, "BC");
    assert.deepEqual(await money(order), charged);
    const [entry] = await comments(order);
    assert.equal(entry.message, "Changed the shipping address to another region. Tax and shipping were charged for the old address and were not worked out again.");
  });

  test("on a Stripe Tax shop an order that renews no subscription still moves to another province, as on any shop", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const charged = await money(order);
    await w.t.pool.query("update base.cm__shops set tax_mode = 'stripe_tax' where org_id = $1", [w.shop.orgId]);
    try {
      await w.ok("PATCH", `/orders/${order.number}`, { shippingAddress: VANCOUVER });
    } finally {
      await w.t.pool.query("update base.cm__shops set tax_mode = 'none' where org_id = $1", [w.shop.orgId]);
    }
    assert.equal((await row(order)).shipping_address.provinceCode, "BC");
    assert.deepEqual(await money(order), charged);
    assert.equal((await comments(order))[0].message, "Changed the shipping address to another region. Tax and shipping were charged for the old address and were not worked out again.");
  });

  test("a partly shipped order may change; a fully shipped or a cancelled one may not", async () => {
    const partly = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    await w.ok("POST", `/orders/${partly.number}/fulfillments`, { lines: [{ orderLineId: await lineOf(partly), quantity: 1 }] }, 201);
    assert.equal((await row(partly)).fulfillment_status, "partial");
    await w.ok("PATCH", `/orders/${partly.number}`, { shippingAddress: BAY_ST });
    assert.equal((await row(partly)).shipping_address.address1, "200 Bay St");

    const shipped = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${shipped.number}/fulfillments`, {}, 201);
    const refusedShipped = await w.admin("PATCH", `/orders/${shipped.number}`, { shippingAddress: BAY_ST });
    assert.equal(refusedShipped.status, 409, JSON.stringify(refusedShipped.json));
    assert.match(refusedShipped.json.error, /shipped/);

    const cancelled = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${cancelled.number}/cancel`, { reason: "customer", restock: true });
    const refusedCancelled = await w.admin("PATCH", `/orders/${cancelled.number}`, { shippingAddress: BAY_ST });
    assert.equal(refusedCancelled.status, 409, JSON.stringify(refusedCancelled.json));
    assert.match(refusedCancelled.json.error, /cancelled/);
    for (const o of [shipped, cancelled]) assert.equal((await row(o)).shipping_address.address1, "1 Main St");
  });

  test("an order that ships to no address (none given, pickup, local delivery) is refused with 409: an address is not added or moved there", async () => {
    const none = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const pickup = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const local = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.t.pool.query("update base.cm__orders set shipping_address = null where id = $1", [none.id]);
    await w.t.pool.query(`update base.cm__orders set shipping_method = '{"title":"Pick up in store","amountMinor":"0","kind":"pickup"}'::jsonb where id = $1`, [pickup.id]);
    await w.t.pool.query(`update base.cm__orders set shipping_method = '{"title":"Local delivery","amountMinor":"500","kind":"local_delivery"}'::jsonb where id = $1`, [local.id]);
    for (const [o, why] of [[none, /no shipping address/], [pickup, /picked up/], [local, /local delivery/]] as const) {
      const before = await row(o);
      const res = await w.admin("PATCH", `/orders/${o.number}`, { shippingAddress: BAY_ST });
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.match(res.json.error, why);
      assert.deepEqual(await row(o), before);
      assert.deepEqual(await comments(o), []);
    }
  });

  test("a bad address is refused with the field it is about, and nothing changes", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const before = await row(order);
    const cases: [unknown, string][] = [
      [null, "shippingAddress"],
      [{}, "shippingAddress"],
      [{ ...BAY_ST, address1: " " }, "address1"],
      [{ ...BAY_ST, countryCode: "ZZ" }, "countryCode"],
      [{ ...BAY_ST, provinceCode: "NY" }, "provinceCode"],
      [{ ...BAY_ST, countryCode: "US", provinceCode: null, zip: "10001" }, "provinceCode"],
      [{ ...BAY_ST, city: "<b>Toronto</b>" }, "city"],
      [{ ...BAY_ST, favouriteColour: "teal" }, "favouriteColour"],
    ];
    for (const [shippingAddress, field] of cases) {
      const res = await w.admin("PATCH", `/orders/${order.number}`, { shippingAddress });
      assert.equal(res.status, 400, `${JSON.stringify(shippingAddress)}: ${JSON.stringify(res.json)}`);
      assert.match(JSON.stringify(res.json), new RegExp(field), `${JSON.stringify(shippingAddress)} names ${field}`);
    }
    assert.deepEqual(await row(order), before);
    assert.deepEqual(await comments(order), []);
  });

  test("Admin GraphQL orderUpdate takes shippingAddress, and answers a bad one with a userError", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const id = `gid://shopify/Order/${await legacy(order)}`;
    const mutation = `mutation($input: OrderInput!) { orderUpdate(input: $input) { order { id shippingAddress { address1 city provinceCode zip countryCodeV2 } } userErrors { field message code } } }`;
    const ok = await gql(mutation, { input: { id, shippingAddress: VANCOUVER } });
    assert.equal(ok.errors, undefined, JSON.stringify(ok.errors));
    assert.deepEqual(ok.data.orderUpdate.userErrors, []);
    assert.deepEqual(ok.data.orderUpdate.order.shippingAddress, { address1: "800 Robson St", city: "Vancouver", provinceCode: "BC", zip: "V6Z 3B7", countryCodeV2: "CA" });
    const bad = await gql(mutation, { input: { id, shippingAddress: { ...VANCOUVER, countryCode: "ZZ" } } });
    assert.equal(bad.data.orderUpdate.order, null);
    assert.ok(bad.data.orderUpdate.userErrors.length > 0);
    assert.equal((await row(order)).shipping_address.address1, "800 Robson St");
  });
});
