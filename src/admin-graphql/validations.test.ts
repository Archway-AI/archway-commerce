import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createApp, installApp, uninstallApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { functionRuns } from "../db/schema.ts";
import { fanOut } from "../events/webhooks.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import type { Json } from "../orders/test-support.ts";

const target = "cart.validations.generate.run";
const fields = `id title enabled blockOnFailure createdAt
  shopifyFunction { id handle apiType app { id title } }
  errorHistory { firstOccurredAt errorsFirstOccurredAt hasBeenSharedSinceLastError hasSharedRecentErrors }
  config:metafield(key:"config"){id namespace key type jsonValue ownerType compareDigest
    owner { ... on Validation { id errorHistory {firstOccurredAt} } }}
  metafields(first:3){nodes{id key jsonValue}}`;
const errors = "userErrors { code field message }";
const create = `mutation($input:ValidationCreateInput!){ result:validationCreate(validation:$input){validation{${fields}} ${errors}} }`;
const update = `mutation($id:ID!,$input:ValidationUpdateInput!){ result:validationUpdate(id:$id,validation:$input){validation{${fields}} ${errors}} }`;
const remove = `mutation($id:ID!){result:validationDelete(id:$id){deletedId ${errors}}}`;
const lookup = `query($id:ID!){ validation(id:$id){${fields}} }`;
const nodes = `query($ids:[ID!]!){nodes(ids:$ids){id ... on Validation {title} ... on Metafield {value}}}`;
const list = `query($after:String){ validations(first:1,after:$after,sortKey:CREATED_AT) {
  edges{cursor node{id}} nodes {id} pageInfo {endCursor hasNextPage hasPreviousPage}
} reverse:validations(first:1,reverse:true,sortKey:ID){nodes{id}} }`;
const functions = `query($id:String!){ shopifyFunction(id:$id){ id } shopifyFunctions(apiType:"validation",first:5){nodes{id}} }`;
const config = { key: "config", type: "json", value: '{"max":3}' };
const installer = { display: "tester", keyId: null };

describe("App-owned cart and checkout validations through the Admin API", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("agql_validations", {
      events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
    });
  });
  after(() => s.dropAll());

  async function call(token: string, query: string, variables: Json = {}, key: string = randomUUID(), hold = false) {
    const res = await s.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: {
        "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key,
        ...(hold ? { "x-archway-approval": "required" } : {}),
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json() as Json;
    return { status: res.status, data: body.data, errors: body.errors, request: res.headers.get("x-governance-request") };
  }

  async function ok(token: string, query: string, variables: Json = {}, key?: string) {
    const out = await call(token, query, variables, key);
    assert.equal(out.status, 200);
    assert.equal(out.errors, undefined, JSON.stringify(out.errors));
    assert.deepEqual(out.data.result?.userErrors ?? [], []);
    return out.data;
  }

  const installed = (title: string, scope = "write_validations", org = s.orgId) => withTx(s.db, async tx => {
    const app = await createApp(tx, org, { title, kind: "custom", scopes: [scope] }, "tester");
    const grant = await installApp(tx, org, app.id, [scope], installer, { merge: false });
    return { id: app.id, root: "app--" + app.legacyId, token: grant.token!.token };
  });
  const deploy = (appId: string, handle: string) => s.ok("POST", "/functions", {
    appId, target, apiType: "validation", apiVersion: "2026-10", handle, title: "Check the cart",
    inputQuery: "query { cart { lines { id } } }",
    wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
  }, 201);

  test("create, update and delete replay the original validation and failure history", async () => {
    const app = await installed("Quantity limit");
    const fn = await deploy(app.id, "limit");
    const { token } = app;
    const input = { functionHandle: fn.handle, metafields: [config, { namespace: "$app:settings", key: "valid", type: "boolean", value: "true" }] };
    const key = randomUUID();
    const first = await ok(token, create, { input }, key);
    const saved = first.result.validation;
    const { id } = saved;
    assert.match(id, /\/Validation\//);
    assert.equal(saved.title, fn.title);
    assert.equal(saved.enabled, false);
    assert.equal(saved.blockOnFailure, false);
    assert.equal(saved.errorHistory, null);
    assert.equal(saved.shopifyFunction.id, fn.id);
    assert.equal(saved.shopifyFunction.app.title, "Quantity limit");
    assert.equal(saved.config.ownerType, "VALIDATION");
    assert.equal(saved.config.owner.id, id);
    assert.equal(saved.config.namespace, app.root);
    assert.deepEqual(saved.config.jsonValue, { max: 3 });
    assert.deepEqual((await ok(token, lookup, { id })).validation, saved);
    assert.deepEqual((await ok(token, nodes, { ids: [id, saved.config.id] })).nodes, [{ id, title: fn.title }, { id: saved.config.id, value: config.value }]);

    const changes = { id, input: { title: "Five items", enable: true, blockOnFailure: true, metafields: [{ id: saved.config.id, value: '{"max":5}' }] } };
    const updateKey = randomUUID();
    const changed = await ok(token, update, changes, updateKey);
    const edited = changed.result.validation;
    assert.equal(edited.enabled, true);
    assert.equal(edited.blockOnFailure, true);
    assert.equal(edited.config.id, saved.config.id);
    assert.notEqual(edited.config.compareDigest, saved.config.compareDigest);
    assert.deepEqual(edited.metafields.nodes.map((field: Json) => field.jsonValue), [{ max: 5 }, true]);
    const conflict = await call(token, update, { id, input: { title: "Other" } }, updateKey);
    assert.equal(conflict.data.result.userErrors[0].code, "GOVERNANCE_DENIED");

    const second = (await ok(token, create, { input: { functionHandle: fn.handle, title: "Other rule" } })).result.validation;
    const page = await ok(token, list);
    assert.deepEqual(page.validations.nodes, [{ id }]);
    assert.equal(page.validations.pageInfo.hasNextPage, true);
    assert.equal(page.reverse.nodes[0].id, [id, second.id].sort().at(-1));
    const next = await ok(token, list, { after: page.validations.pageInfo.endCursor });
    assert.deepEqual(next.validations.nodes, [{ id: second.id }]);
    assert.equal(next.validations.pageInfo.hasPreviousPage, true);

    const at = "2026-12-26T18:00:00Z";
    await s.db.insert(functionRuns).values({
      orgId: s.orgId, id: randomUUID(), functionId: fn.id, validationId: id.split("/").at(-1), target,
      status: "failure", fuelLimit: 100n, errorCode: "INVALID_OUTPUT", createdAt: new Date(at),
    });
    assert.equal((await ok(token, lookup, { id: second.id })).validation.errorHistory, null);
    const reset = { id, input: { title: "Disabled" } };
    const resetKey = randomUUID();
    const disabled = (await ok(token, update, reset, resetKey)).result.validation;
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.blockOnFailure, false);
    assert.deepEqual(disabled.errorHistory, {
      firstOccurredAt: at, errorsFirstOccurredAt: at, hasSharedRecentErrors: false, hasBeenSharedSinceLastError: false,
    });
    assert.equal(disabled.config.owner.errorHistory.firstOccurredAt, at);
    const deleteKey = randomUUID();
    const deleted = await ok(token, remove, { id }, deleteKey);
    assert.equal(deleted.result.deletedId, id);
    assert.deepEqual(await ok(token, create, { input }, key), first);
    assert.deepEqual(await ok(token, update, changes, updateKey), changed);
    assert.deepEqual((await ok(token, update, reset, resetKey)).result.validation, disabled);
    assert.deepEqual(await ok(token, remove, { id }, deleteKey), deleted);
    assert.deepEqual((await ok(token, nodes, { ids: [id, saved.config.id] })).nodes, [null, null]);
    assert.deepEqual((await ok(token, list)).validations.nodes, [{ id: second.id }]);
  });

  for (const kind of ["validation", "paymentCustomization", "deliveryCustomization"] as const) {
    test(`${kind} metafields track individual insert and update times across edits and replay`, async () => {
      const validation = kind === "validation";
      const delivery = kind === "deliveryCustomization";
      const scope = delivery ? "write_delivery_customizations" : "write_payment_customizations";
      const customizationInput = delivery ? "DeliveryCustomizationInput" : "PaymentCustomizationInput";
      const app = await installed("Field dates " + kind, validation ? "write_validations" : scope);
      const fn = validation ? await deploy(app.id, "field-dates") : await s.ok("POST", "/functions", {
        appId: app.id, target: delivery ? "cart.delivery-options.transform.run" : "cart.payment-methods.transform.run",
        handle: "field-dates", title: "Fields",
        inputQuery: "query { cart { lines { id } } }",
        wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
      }, 201);
      const selection = "id createdAt metafields(first:3) {nodes {id key value createdAt updatedAt}}";
      const add = `mutation($input:${validation ? "ValidationCreateInput" : customizationInput}!) {
        result:${kind}Create(${kind}:$input) { item:${kind} {${selection}} ${errors} }
      }`;
      const edit = `mutation($id:ID!, $input:${validation ? "ValidationUpdateInput" : customizationInput}!) {
        result:${kind}Update(id:$id, ${kind}:$input) { item:${kind} {${selection}} ${errors} }
      }`;
      const first = (await ok(app.token, add, { input: { functionHandle: fn.handle, title: "First", metafields: [config] } })).result.item;
      const { id } = first;
      const [a] = first.metafields.nodes;
      assert.equal(a.createdAt, first.createdAt);
      assert.equal(a.updatedAt, a.createdAt);
      // The API serializes dates to whole seconds. Cross a boundary between distinct writes.
      const nextSecond = () => setTimeout(1001 - Date.now() % 1000);
      await nextSecond();
      const append = { id, input: { metafields: [{ ...config, key: "second" }] } };
      const key = randomUUID();
      const added = await ok(app.token, edit, append, key);
      const [unchanged, b] = added.result.item.metafields.nodes;
      assert.deepEqual(unchanged, a);
      assert.ok(Date.parse(b.createdAt) > Date.parse(a.createdAt));
      assert.equal(b.updatedAt, b.createdAt);
      await nextSecond();
      const patch = { id, input: { metafields: [{ id: a.id, value: '{"max":9}' }] } };
      const edited = (await ok(app.token, edit, patch)).result.item;
      const [changed, preserved] = edited.metafields.nodes;
      assert.equal(changed.id, a.id);
      assert.equal(changed.createdAt, a.createdAt);
      assert.ok(Date.parse(changed.updatedAt) > Date.parse(b.createdAt));
      assert.deepEqual(preserved, b);
      assert.deepEqual((await ok(app.token, edit, patch)).result.item, edited);
      assert.deepEqual((await ok(app.token, edit, { id, input: { title: "Renamed" } })).result.item, edited);
      assert.deepEqual(await ok(app.token, edit, append, key), added);
      const fieldNodes = await ok(app.token, `query($ids:[ID!]!) {
        nodes(ids:$ids) { ... on Metafield { id key value createdAt updatedAt } }
      }`, { ids: [a.id, b.id] });
      assert.deepEqual(fieldNodes.nodes, [changed, preserved]);
    });
  }

  test("older registration fields retain their fallback dates when the registration changes", async () => {
    const app = await installed("Legacy configuration");
    const fn = await deploy(app.id, "legacy-dates");
    const { id } = (await ok(app.token, create, { input: { functionHandle: fn.handle, metafields: [config] } })).result.validation;
    // Reproduce a row written before field dates were stored.
    await s.pool.query(`update base.cm__cart_validations set
      created_at='2024-01-01T00:00:00Z', updated_at='2025-01-01T00:00:00Z',
      metafields=jsonb_build_array((metafields->0) - 'createdAt' - 'updatedAt')
      where org_id=$1 and function_id=$2`, [s.orgId, fn.id]);
    const read = async () => (await ok(app.token, `query($id:ID!) {
      validation(id:$id) { metafield(key:"config") {createdAt updatedAt} }
    }`, { id })).validation.metafield;
    const prior = { createdAt: "2024-01-01T00:00:00Z", updatedAt: "2025-01-01T00:00:00Z" };
    assert.deepEqual(await read(), prior);
    await ok(app.token, update, { id, input: { title: "New title" } });
    assert.deepEqual(await read(), prior);
    await ok(app.token, update, { id, input: { metafields: [{ ...config, key: "another" }] } });
    assert.deepEqual(await read(), prior);
  });

  test("ownership, typed IDs, current grants and installation status govern direct and nested reads", async () => {
    const app = await installed("Private rule");
    const fn = await deploy(app.id, "private");
    const args = { input: { functionHandle: fn.handle, metafields: [config], enable: true } };
    const { id, config: field } = (await ok(app.token, create, args)).result.validation;
    const sibling = await installed("Another validation");
    const elsewhere = await installed("Private rule", "write_validations", (await seedShop(s.db)).orgId);
    for (const { token } of [sibling, elsewhere]) {
      assert.equal((await ok(token, lookup, { id })).validation, null);
      assert.deepEqual((await ok(token, nodes, { ids: [id, field.id] })).nodes, [null, null]);
      assert.deepEqual(await ok(token, functions, { id: fn.id }), { shopifyFunction: null, shopifyFunctions: { nodes: [] } });
      assert.equal((await call(token, create, args)).data.result.userErrors[0].code, "FUNCTION_NOT_FOUND");
      for (const denied of [await call(token, update, { id, input: { title: "Bad" } }), await call(token, remove, { id })]) {
        assert.equal(denied.data.result.userErrors[0].code, "NOT_FOUND");
        assert.equal(denied.request, null);
      }
    }
    assert.equal((await ok(app.token, lookup, { id: id.replace("/Validation/", "/PaymentCustomization/") })).validation, null);
    assert.equal((await call(ADMIN_TOKEN, create, args)).errors[0].extensions.code, "ACCESS_DENIED");
    const grant = (scope: string) => withTx(s.db, tx => installApp(tx, s.orgId, app.id, [scope], installer, { merge: false }));
    await grant("read_validations");
    assert.equal((await ok(app.token, lookup, { id })).validation.enabled, false);
    assert.equal((await ok(app.token, functions, { id: fn.id })).shopifyFunction.id, fn.id);
    for (const denied of [await call(app.token, create, args), await call(app.token, remove, { id }),
      await call(app.token, update, { id, input: { enable: true } })]) {
      assert.equal(denied.errors[0].extensions.code, "ACCESS_DENIED");
      assert.equal(denied.request, null);
    }
    await grant("read_products");
    for (const denied of [await call(app.token, lookup, { id }), await call(app.token, list), await call(app.token, nodes, { ids: [id] })]) {
      assert.equal(denied.errors[0].extensions.code, "ACCESS_DENIED");
    }
    assert.deepEqual((await ok(app.token, nodes, { ids: [field.id] })).nodes, [null]);
    assert.deepEqual(await ok(app.token, functions, { id: fn.id }), { shopifyFunction: null, shopifyFunctions: { nodes: [] } });
    await withTx(s.db, tx => uninstallApp(tx, s.orgId, app.id, async () => ({})));
    assert.equal((await call(app.token, list)).status, 401);
    const reinstalled = (await grant("write_validations")).token!.token;
    assert.deepEqual((await ok(reinstalled, list)).validations.nodes, []);
    assert.deepEqual(await ok(reinstalled, functions, { id: fn.id }), { shopifyFunction: null, shopifyFunctions: { nodes: [] } });
  });

  test("bad inputs and stale approval cannot change a rule", async () => {
    const app = await installed("Approval checks");
    const fn = await deploy(app.id, "approval");
    const input = { functionHandle: fn.handle };
    assert.match((await call(app.token, create, { input: { functionId: fn.id } })).errors[0].message, /functionId/);
    for (const [invalid, code] of [
      [{ title: "No handle" }, "MISSING_FUNCTION_IDENTIFIER"], [{ ...input, title: "  " }, "BLANK"],
      [{ ...input, title: "a".repeat(256) }, "TOO_LONG"], [{ ...input, metafields: [config, config] }, "INVALID_VALUE"],
      [{ ...input, metafields: [{ ...config, value: "{" }] }, "INVALID_VALUE"],
    ]) {
      const reply = await call(app.token, create, { input: invalid });
      assert.equal(reply.data.result.userErrors[0].code, code);
      assert.equal(reply.request, null);
    }
    const { id } = (await ok(app.token, create, { input })).result.validation;
    const held = await call(app.token, update, { id, input: { enable: true } }, randomUUID(), true);
    assert.equal(held.data.result.userErrors[0].code, "PENDING_APPROVAL");
    await ok(app.token, update, { id, input: { title: "Newer version" } });
    const stale = await s.ok("POST", "/approvals/" + held.request + "/approve", {});
    assert.equal(stale.approval.status, "failed");
    assert.equal((await ok(app.token, lookup, { id })).validation.enabled, false);
  });

  test("registration changes queue only for the installation that owns them", async () => {
    const owner = await installed("Subscriber");
    const sibling = await installed("Observer", "read_validations");
    const basic = await installed("No grant", "read_products");
    const subscribe = (token: string) => s.app.request("/admin/api/2026-10/webhooks.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ webhook: { topic: "validations/update", address: "https://app.example.com/updates", format: "json" } }),
    });
    const response = await subscribe(owner.token);
    assert.equal(response.status, 201);
    const { webhook } = await response.json() as Json;
    assert.equal((await subscribe(sibling.token)).status, 201);
    assert.equal((await subscribe(basic.token)).status, 422);
    const fn = await deploy(owner.id, "subscriber");
    const { id } = (await ok(owner.token, create, { input: { functionHandle: fn.handle, metafields: [config] } })).result.validation;
    await ok(owner.token, update, { id, input: { enable: true, blockOnFailure: true } });
    await ok(owner.token, remove, { id });
    await fanOut(s.db, new Date(), s.orgId);
    const { rows } = await s.pool.query(`select s.legacy_id::text as subscription, o.payload
      from base.cm__webhook_deliveries d join base.cm__webhook_subscriptions s on s.org_id=d.org_id and s.id=d.subscription_id
      join base.cm__outbox o on o.org_id=d.org_id and o.id=d.outbox_id
      where d.org_id=$1 and o.topic='validations/update' and o.payload->>'function_id'=$2
      order by o.payload->>'operation'`, [s.orgId, fn.id]);
    assert.deepEqual(rows.map(row => row.subscription), Array(3).fill(String(webhook.id)));
    assert.deepEqual(rows.map(row => row.payload.operation), ["create", "delete", "update"]);
    assert.equal(rows[2].payload.block_on_failure, true);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row.payload).sort(), ["block_on_failure", "enabled", "function_id", "id", "operation", "version"]);
    }
  });
});
