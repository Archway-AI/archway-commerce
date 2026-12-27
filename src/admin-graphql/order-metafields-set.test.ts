// ORDER-METAFIELDS-SET1: an app writes an order's metafields with Admin GraphQL metafieldsSet, as Shopify allows an app holding write_orders (a thank-you survey's
// answers). Each owner in a batch needs its own scope; the order is found in the caller's shop only; the value, which is the buyer's words, is never stored in
// governance history; and erasing the customer erases it. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { erase } from "../customer/erasure-test-support.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

type Json = any;
const SET = `mutation($metafields: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $metafields) {
  metafields { key namespace value type ownerType } userErrors { field message code } } }`;
const READ = `query($id: ID!) { order(id: $id) { id metafield(namespace: "survey", key: "answer") { value type } } }`;
const PRODUCT = "gid://shopify/Product/100";
/** Apps need the webhook signing key on the server. */
const events: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };

describe("metafieldsSet on an order", () => {
  let w: OrderWorld;
  let owner: { id: string; key: string };
  let orderGid: string;
  let orderId: string;
  let customerId: string;
  let n = 0;
  before(async () => {
    w = await orderWorld("ordermf", { events });
    owner = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Owner" });
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "survey.buyer@example.test" });
    orderId = order.id;
    customerId = String(order.customerId);
    orderGid = `gid://shopify/Order/${order.legacyId}`;
  });
  after(async () => { await w.done(); });

  const gql = async (token: string, query: string, variables: Json = {}, headers: Record<string, string> = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...headers }, body: JSON.stringify({ query, variables }) });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text) as Json, text };
  };
  const rest = async (orgId: string, key: string, method: string, path: string, body?: unknown) => {
    const res = await w.app.request(`/admin/v1/orgs/${orgId}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const tokenFor = async (scopes: string[], orgId = w.shop.orgId, key = owner.key) => {
    const made = await rest(orgId, key, "POST", "/apps", { title: `Survey ${++n}`, kind: "custom", scopes });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const installed = await rest(orgId, key, "POST", `/apps/${made.json.app.id}/install`, {});
    assert.equal(installed.status, 200, JSON.stringify(installed.json));
    return installed.json.accessToken as string;
  };
  const entry = (ownerId: string, value: string, namespace = "survey", key = "answer") => ({ ownerId, namespace, key, type: "single_line_text_field", value });
  const set = (token: string, metafields: Json[], headers?: Record<string, string>) => gql(token, SET, { metafields }, headers);
  const rows = async (namespace: string) => (await w.t.pool.query("select owner_type, value from base.cm__metafields where org_id = $1 and namespace = $2 order by owner_type", [w.shop.orgId, namespace])).rows;
  const requests = async () => (await w.t.pool.query("select count(*)::int n from base.cm__gov_requests where org_id = $1 and action = 'cm.metafield.set'", [w.shop.orgId])).rows[0].n as number;
  const denied = (out: { json: Json }, scope: string) => {
    assert.equal(out.json.errors?.[0]?.extensions?.code, "ACCESS_DENIED", JSON.stringify(out.json));
    assert.deepEqual(out.json.errors[0].path, ["metafieldsSet"]);
    assert.equal(out.json.errors[0].message, `Access denied for metafieldsSet field. Required access: \`${scope}\` access scope.`);
    assert.equal(out.json.data.metafieldsSet, null);
  };

  test("an app with write_orders and no product scope writes an order metafield and reads it back", async () => {
    const token = await tokenFor(["read_orders", "write_orders", "read_customers"]);
    const out = await set(token, [entry(orderGid, "Found you on a podcast")]);
    assert.equal(out.json.errors, undefined, JSON.stringify(out.json));
    assert.deepEqual(out.json.data.metafieldsSet, {
      metafields: [{ key: "answer", namespace: "survey", value: "Found you on a podcast", type: "single_line_text_field", ownerType: "ORDER" }], userErrors: [],
    });
    const read = await gql(token, READ, { id: orderGid });
    assert.equal(read.json.errors, undefined, JSON.stringify(read.json));
    assert.deepEqual(read.json.data.order.metafield, { value: "Found you on a podcast", type: "single_line_text_field" });
    // Without read_customers the value is personal data the app may not read back (the order's metafield is a personal projection), but the write still runs.
    const plain = await tokenFor(["write_orders"]);
    assert.equal((await set(plain, [entry(orderGid, "Second answer")])).json.data.metafieldsSet.userErrors.length, 0);
    assert.equal((await gql(plain, READ, { id: orderGid })).json.data.order.metafield, null);
    assert.deepEqual((await gql(token, READ, { id: orderGid })).json.data.order.metafield.value, "Second answer");
  });

  test("write_orders alone is refused a product's metafield, and a batch with a product writes nothing", async () => {
    const token = await tokenFor(["write_orders"]);
    const before = await requests();
    denied(await set(token, [entry(PRODUCT, "nope", "ordersonly")]), "write_products");
    denied(await set(token, [entry(orderGid, "order part", "ordersonly"), entry(PRODUCT, "product part", "ordersonly")]), "write_products");
    assert.deepEqual(await rows("ordersonly"), [], "nothing written");
    assert.equal(await requests(), before, "no governance request stored");
  });

  test("write_products alone writes catalog metafields and is refused an order's, alone or in a batch", async () => {
    const token = await tokenFor(["write_products"]);
    const variant = `gid://shopify/ProductVariant/${(await w.t.pool.query("select legacy_id from base.cm__variants where org_id = $1 and id = $2", [w.shop.orgId, w.shop.B.id])).rows[0].legacy_id}`;
    const ok = await set(token, [entry(PRODUCT, "product value", "productsonly"), entry(variant, "variant value", "productsonly")]);
    assert.equal(ok.json.errors, undefined, JSON.stringify(ok.json));
    assert.deepEqual(ok.json.data.metafieldsSet.userErrors, []);
    assert.deepEqual((await rows("productsonly")).map((r) => r.owner_type), ["PRODUCT", "PRODUCTVARIANT"]);
    const before = await requests();
    denied(await set(token, [entry(orderGid, "nope", "productsdenied")]), "write_orders");
    denied(await set(token, [entry(PRODUCT, "product part", "productsdenied"), entry(orderGid, "order part", "productsdenied")]), "write_orders");
    assert.deepEqual(await rows("productsdenied"), []);
    assert.equal(await requests(), before);
  });

  test("an app with both scopes writes a mixed batch in one request; staff keys are not limited by scopes", async () => {
    const token = await tokenFor(["write_orders", "write_products"]);
    const out = await set(token, [entry(orderGid, "mixed order", "mixed"), entry(PRODUCT, "mixed product", "mixed")]);
    assert.equal(out.json.errors, undefined, JSON.stringify(out.json));
    assert.deepEqual(out.json.data.metafieldsSet.metafields.map((m: Json) => [m.ownerType, m.value]), [["ORDER", "mixed order"], ["PRODUCT", "mixed product"]]);
    assert.deepEqual((await rows("mixed")).map((r) => [r.owner_type, r.value]), [["ORDER", "mixed order"], ["PRODUCT", "mixed product"]]);
    const staff = await set(owner.key, [entry(orderGid, "by the owner", "staff"), entry(PRODUCT, "by the owner", "staff")]);
    assert.equal(staff.json.errors, undefined, JSON.stringify(staff.json));
    assert.deepEqual(staff.json.data.metafieldsSet.userErrors, []);
    assert.equal((await rows("staff")).length, 2);
  });

  test("another shop's order is not found, by its legacy id or its uuid, and nothing of it changes", async () => {
    const other = await seedShop(w.db);
    const otherOwner = await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other owner" });
    const token = await tokenFor(["write_orders", "read_orders"], other.orgId, otherOwner.key);
    for (const id of [orderGid, `gid://shopify/Order/${orderId}`]) {
      const out = await set(token, [entry(id, "cross-shop", "crossorg")]);
      assert.equal(out.json.errors, undefined, JSON.stringify(out.json));
      assert.deepEqual(out.json.data.metafieldsSet, { metafields: null, userErrors: [{ field: ["metafields", "0", "ownerId"], message: "Metafield owner not found", code: "INVALID" }] });
    }
    assert.equal((await gql(token, READ, { id: orderGid })).json.data.order, null);
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__metafields where namespace = 'crossorg'")).rows[0].n, 0);
  });

  test("the input is checked as for any owner: namespace, compareDigest, 1 to 25, a missing order, and the definition's validations", async () => {
    const token = await tokenFor(["write_orders"]);
    const errors = async (metafields: Json[]) => (await set(token, metafields)).json.data.metafieldsSet.userErrors;
    assert.deepEqual(await errors([{ ownerId: orderGid, key: "answer", type: "single_line_text_field", value: "x" }]),
      [{ field: ["metafields", "0", "namespace"], message: "An explicit namespace is required", code: "BLANK" }]);
    assert.deepEqual(await errors([{ ...entry(orderGid, "x"), compareDigest: "abc" }]),
      [{ field: ["metafields", "0", "compareDigest"], message: "Invalid compare digest", code: "INVALID_COMPARE_DIGEST" }]);
    assert.equal((await errors([]))[0].message, "Provide 1 to 25 metafields");
    assert.equal((await errors(Array.from({ length: 26 }, (_, i) => entry(orderGid, "x", "many", `k${i}`))))[0].message, "Provide 1 to 25 metafields");
    assert.deepEqual(await errors([entry("gid://shopify/Order/987654321", "x")]), [{ field: ["metafields", "0", "ownerId"], message: "Metafield owner not found", code: "INVALID" }]);
    // A definition of the order's key fixes its type and its rules (here: at most 5 characters), as it does for a product's.
    const def = await rest(w.shop.orgId, owner.key, "POST", "/metafield-definitions", {
      ownerType: "ORDER", namespace: "survey", key: "short", name: "Short", type: "single_line_text_field", validations: [{ name: "max", value: "5" }],
    });
    assert.equal(def.status, 201, JSON.stringify(def.json));
    const tooLong = await errors([entry(orderGid, "far too long", "survey", "short")]);
    assert.equal(tooLong[0].code, "INVALID_VALUE", JSON.stringify(tooLong));
    assert.deepEqual(tooLong[0].field, ["metafields", "0", "value"]);
    assert.deepEqual(await errors([entry(orderGid, "fine", "survey", "short")]), []);
    assert.deepEqual(await rows("many"), []);
  });

  test("conditional writes race once, replay the receipt and roll back an entire stale batch", async () => {
    const token = await tokenFor(["write_orders", "read_orders", "read_customers", "write_products"]);
    const fields = "value jsonValue sizeInBytes compareDigest createdAt updatedAt";
    const write = async (items: Json[], key: string) => {
      const out = await gql(token, SET.replace("key namespace value type ownerType", fields), { metafields: items }, { "idempotency-key": key });
      assert.equal(out.json.errors, undefined, JSON.stringify(out.json));
      return out.json.data.metafieldsSet;
    };
    const read = async () => {
      const out = await gql(token, READ.replace("value type", fields).replace("survey", "concurrent"), { id: orderGid });
      assert.equal(out.json.errors, undefined, JSON.stringify(out.json));
      return out.json.data.order.metafield;
    };
    const item = (value: string, compareDigest: string | null) => ({ ...entry(orderGid, value, "concurrent"), compareDigest });
    const creates = await Promise.all(["café", "🌲"].map((v, i) => write([item(v, null)], "conditional-create-" + i)));
    const initial = await read();
    assert.equal(creates.filter(r => r.metafields).length, 1);
    assert.equal(creates.find(r => !r.metafields).userErrors[0].code, "STALE_OBJECT");
    assert.deepEqual(creates.find(r => r.metafields).metafields[0], initial);
    assert.equal(initial.sizeInBytes, Buffer.byteLength(initial.value));
    assert.equal(initial.jsonValue, initial.value);
    assert.match(initial.compareDigest, /^[0-9a-f]{64}$/);
    const changes = ["left", "right"].map(v => [item(v, initial.compareDigest)]);
    const writes = await Promise.all(changes.map((items, i) => write(items, "conditional-edit-" + i)));
    const winner = writes.findIndex(r => r.metafields);
    assert.ok(winner >= 0);
    assert.equal(writes[1 - winner].userErrors[0].code, "STALE_OBJECT");
    const current = await read();
    assert.deepEqual(current, writes[winner].metafields[0]);
    assert.notEqual(current.compareDigest, initial.compareDigest);
    assert.equal(current.createdAt, initial.createdAt);
    assert.ok(Date.parse(current.updatedAt) >= Date.parse(initial.updatedAt));
    const stale = await write([entry(PRODUCT, "discard", "conditional"), ...changes[winner]], "conditional-stale");
    assert.equal(stale.metafields, null);
    assert.deepEqual(stale.userErrors[0].field, ["metafields", "1", "compareDigest"]);
    assert.equal(stale.userErrors[0].code, "STALE_OBJECT");
    assert.deepEqual(await rows("conditional"), []);
    assert.deepEqual(await read(), current);
    const json = await write([{ ...entry(PRODUCT, '{"count":2}', "conditional"), type: "json", compareDigest: null }], "conditional-json");
    assert.deepEqual(json.metafields[0].jsonValue, { count: 2 });
    const replaced = await write([item("final", current.compareDigest)], "conditional-final");
    assert.deepEqual(await write(changes[winner], "conditional-edit-" + winner), writes[winner]);
    assert.deepEqual(await read(), replaced.metafields[0]);
    const list = [{ ...entry(orderGid, '[ "a", "b" ]', "nested"), type: "list.single_line_text_field", compareDigest: null }];
    const saved = await write(list, "conditional-list");
    assert.deepEqual(saved.metafields[0].jsonValue, ["a", "b"]);
    assert.deepEqual(await write(list, "conditional-list"), saved);
  });

  test("the JSON scalar keeps literal null and precise numbers in the HTTP response", async () => {
    const token = await tokenFor(["write_products"]);
    const input = (key: string, type: string, value: string) => ({ ...entry(PRODUCT, value, "precise", key), type });
    const out = await gql(token, SET.replace("key namespace value type ownerType", "key jsonValue"), {
      metafields: [input("empty", "json", "null"), input("decimal", "number_decimal", "009007199254740993.25"),
        input("integer", "number_integer", "9007199254740995"), input("object", "json", '{"count":9007199254740993}')],
    });
    assert.equal(out.json.errors, undefined, out.text);
    assert.deepEqual(out.json.data.metafieldsSet.userErrors, []);
    assert.equal(out.json.data.metafieldsSet.metafields[0].jsonValue, null);
    assert.match(out.text, /"jsonValue":9007199254740993\.25/);
    assert.match(out.text, /"jsonValue":9007199254740995\b/);
    assert.match(out.text, /"count":9007199254740993\b/);
  });

  test("the generic admin route still refuses an order's metafield", async () => {
    const out = await rest(w.shop.orgId, owner.key, "PUT", "/metafields", { metafields: [{ ownerType: "ORDER", ownerId: orderId, namespace: "survey", key: "rest", type: "single_line_text_field", value: "via rest" }] });
    assert.equal(out.status, 400, JSON.stringify(out.json));
    assert.deepEqual(await rows("rest"), []);
  });

  test("governance history keeps the structure of an order metafield write and none of its value; a retry with the same key replays it", async () => {
    const canary = "canary-survey-answer-7Qz91";
    const token = await tokenFor(["write_orders", "read_customers"]);
    const key = { "idempotency-key": "order-mf-history-1" };
    const out = await set(token, [entry(orderGid, canary, "history"), entry(orderGid, `${canary}-two`, "history", "second")], key);
    assert.deepEqual(out.json.data.metafieldsSet.metafields.map((m: Json) => m.value), [canary, `${canary}-two`]);
    // The same call again replays the stored result, which has no value: the answer still shows what the caller sent.
    const again = await set(token, [entry(orderGid, canary, "history"), entry(orderGid, `${canary}-two`, "history", "second")], key);
    assert.deepEqual(again.json.data.metafieldsSet.metafields.map((m: Json) => m.value), [canary, `${canary}-two`]);
    // The same key with another value is not the same request.
    const changed = await set(token, [entry(orderGid, "another answer!!!", "history"), entry(orderGid, `${canary}-two`, "history", "second")], key);
    assert.equal(changed.json.data.metafieldsSet.metafields, null);
    assert.equal((await rows("history")).map((r) => r.value).sort().join(), [canary, `${canary}-two`].sort().join());

    const { rows: [request] } = await w.t.pool.query("select params, outcome, execution_result from base.cm__gov_requests where org_id = $1 and idempotency_key like '%order-mf-history-1%'", [w.shop.orgId]);
    const [first] = request.params.body.metafields;
    assert.deepEqual({ ...first, valueDigest: typeof first.valueDigest }, {
      ownerType: "ORDER", ownerId: orderId, namespace: "history", key: "answer", type: "single_line_text_field", valueLength: canary.length, valueDigest: "string",
    });
    assert.match(first.valueDigest, /^[0-9a-f]{64}$/);
    assert.equal("value" in first, false);
    assert.equal(request.outcome.ok, true);
    // Every row of every table of the engine: the value is in the order's metafield and nowhere else (no request, receipt, outcome, outbox row or webhook).
    const tables = (await w.t.pool.query("select table_name from information_schema.tables where table_schema = 'base' and table_type = 'BASE TABLE'")).rows.map((r) => r.table_name as string);
    const holding: string[] = [];
    for (const table of tables) {
      const { rows: [{ n }] } = await w.t.pool.query(`select count(*)::int n from base."${table}" x where x::text like $1`, [`%${canary}%`]);
      if (n) holding.push(`${table}:${n}`);
    }
    assert.deepEqual(holding, ["cm__metafields:2"]);
  });

  test("a request a person must approve keeps no value, so it fails when approved and writes nothing", async () => {
    await w.t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2) on conflict (org_id) do update set rules = excluded.rules", [w.shop.orgId, JSON.stringify({ "cm.metafield.set": { level: 1 } })]);
    try {
      const token = await tokenFor(["write_orders"]);
      const out = await set(token, [entry(orderGid, "awaiting a person", "pending")]);
      const [error] = out.json.data.metafieldsSet.userErrors;
      assert.equal(error.code, "PENDING_APPROVAL", JSON.stringify(out.json));
      const requestId = /requestId: ([0-9a-f-]{36})/.exec(error.message)![1];
      const approved = await rest(w.shop.orgId, owner.key, "POST", `/approvals/${requestId}/approve`, {});
      assert.equal(approved.json.approval?.status, "failed", JSON.stringify(approved.json));
      const { rows: [request] } = await w.t.pool.query("select status, outcome, params::text p from base.cm__gov_requests where org_id = $1 and id = $2", [w.shop.orgId, requestId]);
      assert.equal(request.status, "failed");
      assert.equal(request.outcome.code, "INVALID");
      assert.equal(request.p.includes("awaiting a person"), false);
      assert.deepEqual(await rows("pending"), []);
    } finally {
      await w.t.pool.query("delete from base.cm__gov_policy where org_id = $1", [w.shop.orgId]);
    }
  });

  test("erasing the customer erases the order metafields an app wrote", async () => {
    const token = await tokenFor(["write_orders", "read_customers"]);
    await set(token, [entry(orderGid, "words to forget"), entry(orderGid, "more words", "other", "thing")]);
    await set(token, [{ ...entry(orderGid, '["forget"]', "nested"), type: "list.single_line_text_field" }]);
    await erase(w, customerId);
    const left = (await w.t.pool.query("select value from base.cm__metafields where org_id = $1 and owner_type = 'ORDER' and owner_id = $2", [w.shop.orgId, orderId])).rows.map((r) => r.value);
    assert.ok(left.length >= 2);
    assert.deepEqual([...new Set(left)], ["[redacted]"]);
    assert.equal((await gql(token, READ, { id: orderGid })).json.data.order.metafield.value, "[redacted]");
    const erased = await gql(token, READ.replace("survey", "nested").replace("value type", "jsonValue"), { id: orderGid });
    assert.equal(erased.json.data.order.metafield.jsonValue, "[redacted]");
  });
});
