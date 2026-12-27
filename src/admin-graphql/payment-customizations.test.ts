import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { topicNeeds } from "../apps/scopes.ts";
import { createApp, installApp, uninstallApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { functionRuns } from "../db/schema.ts";
import { fanOut } from "../events/webhooks.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import type { Json } from "../orders/test-support.ts";

const config = { key: "settings", type: "json", value: '{"limit":10}' };
const fields = `id title enabled createdAt functionId errorHistory { firstOccurredAt }
  shopifyFunction { id title handle app { id title installation { id } } }
  config:metafield(key:"settings") {
    id namespace key type value compareDigest ownerType owner { ... on PaymentCustomization { id errorHistory { firstOccurredAt } } }
  }
  metafields(first:3) { nodes { id namespace key jsonValue } }`;
const errors = "userErrors { field code message }";
const create = `mutation($input:PaymentCustomizationInput!) {
  result:paymentCustomizationCreate(paymentCustomization:$input){paymentCustomization{${fields}} ${errors}}
}`;
const update = `mutation($id:ID!, $input:PaymentCustomizationInput!) {
  result:paymentCustomizationUpdate(id:$id,paymentCustomization:$input){paymentCustomization{${fields}} ${errors}}
}`;
const remove = `mutation($id:ID!) { result:paymentCustomizationDelete(id:$id){deletedId ${errors}} }`;
const activate = `mutation($ids:[ID!]!, $enabled:Boolean!) { result:paymentCustomizationActivation(ids:$ids,enabled:$enabled){ids ${errors}} }`;
const lookup = `query($id:ID!) { paymentCustomization(id:$id){${fields}} }`;
const list = `query($after:String,$query:String,$reverse:Boolean) {
  paymentCustomizations(first:1,after:$after,query:$query,reverse:$reverse){
    nodes{id title enabled} edges{cursor node{id}} pageInfo{hasNextPage hasPreviousPage endCursor}
  }
}`;
const nodes = `query($ids:[ID!]!) { nodes(ids:$ids){id ... on Metafield {value} ... on PaymentCustomization {title}} }`;
const target = "cart.payment-methods.transform.run";
const installer = { display: "tester", keyId: null };

describe("Payment customization management on the Admin API", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("agql_payment_customization", {
      events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
    });
  });
  after(async () => { await s.dropAll(); });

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
    const reply = await call(token, query, variables, key);
    assert.equal(reply.status, 200);
    assert.equal(reply.errors, undefined, JSON.stringify(reply.errors));
    assert.deepEqual(reply.data.result?.userErrors ?? [], []);
    return reply.data;
  }
  const installed = (title: string, scope = "write_payment_customizations", org = s.orgId) => withTx(s.db, async tx => {
    const app = await createApp(tx, org, { title, kind: "custom", scopes: [scope] }, "tester");
    const grant = await installApp(tx, org, app.id, [scope], installer, { merge: false });
    return { id: app.id, root: "app--" + app.legacyId, token: grant.token!.token };
  });
  const deploy = (appId: string, handle: string) => s.ok("POST", "/functions", {
    appId, target, apiType: "payment_customization", apiVersion: "2026-10", handle, title: "Test payment",
    inputQuery: "query { cart { lines { id } } }",
    wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
  }, 201);

  test("one function supports independent registrations and all four mutations replay their original receipts", async () => {
    const app = await installed("Payment list");
    const fn = await deploy(app.id, "hide-cash");
    const { token } = app;
    const args = { input: { functionHandle: fn.handle, title: "First rule", metafields: [
      config, { namespace: "$app:rules", key: "label", type: "single_line_text_field", value: "Blue" },
    ] } };
    const createKey = randomUUID();
    const saved = await ok(token, create, args, createKey);
    const first = saved.result.paymentCustomization;
    assert.match(first.id, /\/PaymentCustomization\//);
    assert.equal(first.enabled, false);
    assert.equal(first.functionId, fn.id);
    assert.equal(first.shopifyFunction.id, fn.id);
    assert.equal(first.shopifyFunction.handle, fn.handle);
    assert.equal(first.shopifyFunction.app.title, "Payment list");
    assert.equal(first.shopifyFunction.app.id.split("/").at(-1), app.root.slice(5));
    assert.match(first.shopifyFunction.app.installation.id, /\/AppInstallation\//);
    assert.equal(first.config.owner.id, first.id);
    assert.equal(first.config.ownerType, "PAYMENT_CUSTOMIZATION");
    assert.equal(first.config.namespace, app.root);
    assert.equal(first.metafields.nodes[1].namespace, app.root + "--rules");
    assert.deepEqual((await ok(token, lookup, { id: first.id })).paymentCustomization, first);
    const second = (await ok(token, create, { input: { functionHandle: fn.handle, title: "Second rule" } })).result.paymentCustomization;
    const both = { ids: [second.id, first.id], enabled: true };
    const activationKey = randomUUID();
    const activated = await ok(token, activate, both, activationKey);
    assert.deepEqual(activated.result.ids, both.ids);
    const change = { id: first.id, input: { title: "Cash threshold", enabled: false, metafields: [
      { id: first.config.id, value: '{"limit":25}' }, { namespace: "custom", key: "country", type: "single_line_text_field", value: "GB" },
    ] } };
    const updateKey = randomUUID();
    const changed = await ok(token, update, change, updateKey);
    const edited = changed.result.paymentCustomization;
    assert.equal(edited.config.id, first.config.id);
    assert.notEqual(edited.config.compareDigest, first.config.compareDigest);
    assert.deepEqual(edited.metafields.nodes.map((field: Json) => field.jsonValue), [{ limit: 25 }, "Blue", "GB"]);
    assert.deepEqual((await ok(token, nodes, { ids: [first.id, first.config.id] })).nodes, [
      { id: first.id, title: "Cash threshold" }, { id: first.config.id, value: '{"limit":25}' },
    ]);
    const page = (await ok(token, list)).paymentCustomizations;
    assert.deepEqual(page.nodes, [{ id: first.id, title: "Cash threshold", enabled: false }]);
    assert.equal(page.pageInfo.hasNextPage, true);
    const next = (await ok(token, list, { after: page.pageInfo.endCursor })).paymentCustomizations;
    assert.equal(next.pageInfo.hasPreviousPage, true);
    assert.deepEqual(next.nodes, [{ id: second.id, title: "Second rule", enabled: true }]);
    for (const vars of [{ reverse: true }, { query: "enabled:true AND title:sec*" }, { query: "id:" + second.id.split("/").at(-1) }]) {
      assert.deepEqual((await ok(token, list, vars)).paymentCustomizations.nodes, next.nodes);
    }
    const filtered = await ok(token, list, { query: "function_id:" + fn.id + " AND cash" });
    assert.deepEqual(filtered.paymentCustomizations.nodes, page.nodes);
    const conflict = await call(token, activate, { ...both, enabled: false }, activationKey);
    assert.equal(conflict.data.result.userErrors[0].code, "GOVERNANCE_DENIED");
    const deleteKey = randomUUID();
    const deleted = await ok(token, remove, { id: first.id }, deleteKey);
    assert.equal(deleted.result.deletedId, first.id);
    assert.deepEqual(await ok(token, create, args, createKey), saved);
    assert.deepEqual(await ok(token, activate, both, activationKey), activated);
    assert.deepEqual(await ok(token, update, change, updateKey), changed);
    assert.deepEqual(await ok(token, remove, { id: first.id }, deleteKey), deleted);
    assert.deepEqual((await ok(token, nodes, { ids: [first.id, first.config.id] })).nodes, [null, null]);
    assert.deepEqual((await ok(token, list)).paymentCustomizations.nodes, next.nodes);
    assert.deepEqual(topicNeeds("payment_customizations/update"), ["read_payment_customizations"]);
    assert.equal(topicNeeds("functions/update"), null);
    const events = await s.pool.query("select payload from base.cm__outbox where org_id=$1 and topic='payment_customizations/update' and payload->>'function_id'=$2", [s.orgId, fn.id]);
    assert.deepEqual(events.rows.map(e => e.payload.operation).sort(), ["activate", "activate", "create", "create", "delete", "update"]);
    for (const event of events.rows) assert.deepEqual(Object.keys(event.payload).sort(), ["enabled", "function_id", "id", "operation", "version"]);
  });

  test("failure history follows each registration when multiple payment rules use one module", async () => {
    const app = await installed("Run reports");
    const fn = await deploy(app.id, "reporting");
    const add = async (title: string) => (await ok(app.token, create, { input: { functionHandle: fn.handle, title, enabled: true } })).result.paymentCustomization;
    const createArgs = { input: { title: "One", functionHandle: fn.handle, enabled: true, metafields: [config] } };
    const createKey = randomUUID();
    const original = await ok(app.token, create, createArgs, createKey);
    const first = original.result.paymentCustomization;
    assert.equal(first.errorHistory, null);
    const updateArgs = { id: first.id, input: { title: "Updated" } };
    const updateKey = randomUUID();
    const beforeError = await ok(app.token, update, updateArgs, updateKey);
    assert.equal(beforeError.result.paymentCustomization.errorHistory, null);
    const other = await add("Two");
    const start = new Date("2026-11-20T10:30:00Z");
    const failed = { orgId: s.orgId, functionId: fn.id, paymentCustomizationId: first.id.split("/").at(-1), target,
      status: "failure" as const, errorCode: "INVALID_OUTPUT", fuelLimit: 100n };
    await s.db.insert(functionRuns).values([
      { ...failed, id: randomUUID(), createdAt: start },
      { ...failed, id: randomUUID(), createdAt: new Date(start.getTime() + 10000) },
      { ...failed, id: randomUUID(), paymentCustomizationId: other.id.split("/").at(-1), status: "success", errorCode: null },
    ]);
    assert.deepEqual(await ok(app.token, create, createArgs, createKey), original);
    assert.deepEqual(await ok(app.token, update, updateArgs, updateKey), beforeError);
    const laterKey = randomUUID();
    const afterError = await ok(app.token, update, updateArgs, laterKey);
    assert.equal(afterError.result.paymentCustomization.errorHistory.firstOccurredAt, "2026-11-20T10:30:00Z");
    assert.deepEqual(afterError.result.paymentCustomization.config.owner.errorHistory, afterError.result.paymentCustomization.errorHistory);
    const result = await ok(app.token, `{ paymentCustomizations(first:2) { nodes {
      id errorHistory { firstOccurredAt errorsFirstOccurredAt hasBeenSharedSinceLastError hasSharedRecentErrors }
    } } }`);
    assert.deepEqual(result.paymentCustomizations.nodes, [
      { id: first.id, errorHistory: { firstOccurredAt: "2026-11-20T10:30:00Z", errorsFirstOccurredAt: "2026-11-20T10:30:00Z",
        hasBeenSharedSinceLastError: false, hasSharedRecentErrors: false } },
      { id: other.id, errorHistory: null },
    ]);
    await s.db.insert(functionRuns).values({ ...failed, id: randomUUID(), createdAt: new Date(start.getTime() - 10000) });
    assert.deepEqual(await ok(app.token, update, updateArgs, laterKey), afterError);
    const live = (await ok(app.token, lookup, { id: first.id })).paymentCustomization;
    assert.equal(live.errorHistory.firstOccurredAt, "2026-11-20T10:29:50Z");
  });

  test("only the owning installation receives its payment events", async () => {
    const owner = await installed("Payment updates");
    const sibling = await installed("Sibling payments", "read_payment_customizations");
    const unrelated = await installed("No payment grant", "read_products");
    const path = "/admin/api/2026-10/webhooks.json";
    const subscribe = (token: string, topic = "payment_customizations/update") => s.app.request(path, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ webhook: { topic, address: "https://app.example.com/changes", format: "json" } }),
    });
    const response = await subscribe(owner.token);
    assert.equal(response.status, 201);
    const { webhook } = await response.json() as Json;
    assert.equal(webhook.topic, "payment_customizations/update");
    assert.equal((await subscribe(sibling.token)).status, 201);
    const read = (token: string, url: string) => s.app.request(url, { headers: { "x-shopify-access-token": token } });
    const individual = "/admin/api/2026-10/webhooks/" + webhook.id + ".json";
    assert.equal((await read(owner.token, individual)).status, 200);
    assert.equal((await read(sibling.token, individual)).status, 404);
    const subscribed = await read(owner.token, path + "?topic=payment_customizations/update");
    assert.deepEqual((await subscribed.json() as Json).webhooks, [webhook]);
    const gql = await ok(owner.token, "{webhookSubscriptions(first:10){nodes{topic}}}");
    assert.deepEqual(gql.webhookSubscriptions.nodes, []);
    assert.equal((await subscribe(unrelated.token)).status, 422);
    assert.equal((await subscribe(owner.token, "functions/update")).status, 422);
    const fn = await deploy(owner.id, "notify");
    const { id } = (await ok(owner.token, create, { input: { title: "For checkout", functionHandle: fn.handle } })).result.paymentCustomization;
    await ok(owner.token, activate, { ids: [id], enabled: true });
    await ok(owner.token, update, { id, input: { title: "Renamed" } });
    await ok(owner.token, remove, { id });
    // Fan out into the real local delivery queue without dispatching any callback.
    await fanOut(s.db, new Date(), s.orgId);
    const { rows } = await s.pool.query(`select s.legacy_id::text as subscription, o.payload->>'operation' as operation
      from base.cm__webhook_deliveries d join base.cm__webhook_subscriptions s on s.org_id=d.org_id and s.id=d.subscription_id
      join base.cm__outbox o on o.org_id=d.org_id and o.id=d.outbox_id
      where d.org_id=$1 and o.topic='payment_customizations/update' and o.payload->>'function_id'=$2
      order by operation`, [s.orgId, fn.id]);
    assert.deepEqual(rows, ["activate", "create", "delete", "update"].map(operation => ({ subscription: String(webhook.id), operation })));
  });

  test("another app and shop cannot read, edit, delete, or partially activate these IDs", async () => {
    const app = await installed("Hidden methods");
    const fn = await deploy(app.id, "hidden");
    const args = { input: { title: "Private", functionHandle: fn.handle, metafields: [config] } };
    const { id, config: field } = (await ok(app.token, create, args)).result.paymentCustomization;
    const other = await installed("Another app");
    const elsewhere = await installed("Hidden methods", "write_payment_customizations", (await seedShop(s.db)).orgId);
    for (const { token } of [other, elsewhere]) {
      assert.equal((await ok(token, lookup, { id })).paymentCustomization, null);
      assert.deepEqual((await ok(token, nodes, { ids: [id, field.id] })).nodes, [null, null]);
      assert.equal((await call(token, create, args)).data.result.userErrors[0].code, "FUNCTION_NOT_FOUND");
      for (const denied of [await call(token, update, { ...args, id }), await call(token, remove, { id })]) {
        assert.equal(denied.data.result.userErrors[0].code, "PAYMENT_CUSTOMIZATION_NOT_FOUND");
        assert.equal(denied.request, null);
      }
    }
    await deploy(other.id, fn.handle);
    const own = (await ok(other.token, create, args)).result.paymentCustomization;
    const mixed = await call(other.token, activate, { ids: [own.id, id], enabled: true });
    assert.equal(mixed.data.result.userErrors[0].code, "PAYMENT_CUSTOMIZATION_NOT_FOUND");
    assert.equal(mixed.request, null);
    assert.equal((await ok(other.token, lookup, { id: own.id })).paymentCustomization.enabled, false);
    const badField = await call(other.token, update, { id: own.id, input: { metafields: [{ id: field.id, value: "{}" }] } });
    assert.equal(badField.data.result.userErrors[0].code, "INVALID_METAFIELDS");
    const reader = await installed("Reader only", "read_payment_customizations");
    const basic = await installed("Products only", "read_products");
    for (const denied of [await call(reader.token, create, args), await call(reader.token, activate, { ids: [id], enabled: true }),
      await call(basic.token, list), await call(basic.token, lookup, { id }), await call(ADMIN_TOKEN, create, args)]) {
      assert.equal(denied.errors[0].extensions.code, "ACCESS_DENIED");
      assert.equal(denied.request, null);
    }
    assert.deepEqual((await ok(basic.token, nodes, { ids: [field.id] })).nodes, [null]);
  });

  test("validation is atomic and approvals never overwrite changes or survive revocation", async () => {
    const app = await installed("Approval checks");
    const fn = await deploy(app.id, "approval");
    const other = await deploy(app.id, "different");
    const args = { input: { functionHandle: fn.handle, title: "One" } };
    const deprecated = await call(app.token, 'mutation { paymentCustomizationCreate(paymentCustomization:{functionId:"old"}) { userErrors {code} } }');
    assert.match(deprecated.errors[0].message, /functionId/);
    for (const [input, code] of [
      [{ title: "Missing" }, "MISSING_FUNCTION_IDENTIFIER"],
      [{ functionHandle: fn.handle }, "REQUIRED_INPUT_FIELD"],
      [{ ...args.input, metafields: [config, { ...config, namespace: "$app" }] }, "INVALID_METAFIELDS"],
      [{ ...args.input, metafields: [{ ...config, namespace: "app--999999" }] }, "INVALID_METAFIELDS"],
    ]) {
      const result = await call(app.token, create, { input });
      assert.equal(result.data.result.userErrors[0].code, code);
      assert.equal(result.request, null);
    }
    const { id } = (await ok(app.token, create, args)).result.paymentCustomization;
    const replacement = await call(app.token, update, { id, input: { functionHandle: other.handle } });
    assert.equal(replacement.data.result.userErrors[0].code, "FUNCTION_ID_CANNOT_BE_CHANGED");
    const held = await call(app.token, activate, { ids: [id], enabled: true }, randomUUID(), true);
    assert.equal(held.data.result.userErrors[0].code, "PENDING_APPROVAL");
    await ok(app.token, update, { id, input: { title: "Two" } });
    const stale = await s.ok("POST", "/approvals/" + held.request + "/approve", {});
    assert.equal(stale.approval.status, "failed");
    const pending = await call(app.token, remove, { id }, randomUUID(), true);
    assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
    await withTx(s.db, tx => installApp(tx, s.orgId, app.id, ["read_payment_customizations"], installer, { merge: false }));
    const denied = await s.ok("POST", "/approvals/" + pending.request + "/approve", {});
    assert.equal(denied.approval.status, "failed");
    const current = (await ok(app.token, lookup, { id })).paymentCustomization;
    assert.equal(current.title, "Two");
    assert.equal(current.enabled, false);
    await withTx(s.db, tx => uninstallApp(tx, s.orgId, app.id, async () => ({})));
    assert.equal((await call(app.token, list)).status, 401);
  });
});
