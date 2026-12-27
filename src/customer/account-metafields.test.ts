import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeStripe, seedShop } from "../checkout/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { customerApp, newClient, query, signIn } from "./test-support.ts";

const fields = "id namespace key type value jsonValue compareDigest createdAt updatedAt";
const errors = "userErrors { code field elementIndex message }";
const set = `mutation($input:[MetafieldsSetInput!]!) {
  result:metafieldsSet(metafields:$input) { metafields { ${fields} } ${errors} }
}`;
const remove = `mutation($input:[MetafieldIdentifierInput!]!) {
  result:metafieldsDelete(metafields:$input) { deletedMetafields { namespace key ownerId } ${errors} }
}`;
const get = `{ customer { id metafield(namespace:"profile", key:"color") { ${fields} }
  metafields(identifiers:[{namespace:"profile",key:"score"},{namespace:"profile",key:"other"},
    {namespace:"profile",key:"color"},{namespace:"profile",key:"color"}]) { key jsonValue } } }`;

describe("authenticated Customer Account metafields", () => {
  let world: OrderWorld;
  let app: ReturnType<typeof customerApp>;
  let admin: string, token: string, ownerId: string;
  const id = (key: string) => ({ ownerId, namespace: "profile", key });
  async function account(document: string, input: unknown[] = [], accessToken = token) {
    const { status, json } = await query(app, accessToken, document, { input });
    assert.equal(status, 200);
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data.result ?? json.data.customer;
  }

  async function define(key: string, access: string | undefined, create = false, extra: Record<string, unknown> = {}) {
    const operation = create ? "Create" : "Update";
    const document = `mutation($input:MetafieldDefinition${create ? "" : "Update"}Input!) {
      result:metafieldDefinition${operation}(definition:$input) {
        definition:${create ? "created" : "updated"}Definition { access { customerAccount storefront } }
        userErrors { field code message }
      }
    }`;
    const input = { namespace: "profile", key, ownerType: "CUSTOMER", ...(create ? { type: "single_line_text_field", name: key } : {}),
      ...(access ? { access: { customerAccount: access } } : {}), ...extra };
    const response = await world.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": admin },
      body: JSON.stringify({ query: document, variables: { input } }),
    });
    const body = await response.json() as { errors?: unknown; data: { result: { definition?: { access: unknown }; userErrors: unknown[] } } };
    assert.equal(response.status, 200);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result;
  }
  async function grant(key: string, access: string | undefined, create = false, extra?: Record<string, unknown>) {
    const result = await define(key, access, create, extra);
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual(result.definition?.access, { customerAccount: access ?? "NONE", storefront: "NONE" });
  }
  before(async () => {
    world = await orderWorld("accountmetafields");
    app = customerApp(world.db, new FakeStripe());
    const { orgId } = world.shop;
    admin = (await createKey(world.db, { orgId, kind: "person", role: "owner", display: "Operator" })).key;
    token = (await signIn(app, await newClient(world.db, orgId), "reader@example.test")).tokens.access_token;
    ownerId = (await account(get)).id;
  });
  after(async () => { await world?.done(); });

  test("access defaults to NONE and cannot expose Storefront, references or another owner type", async () => {
    await grant("private", undefined, true);
    for (const extra of [{ ownerType: "PRODUCT" }, { type: "product_reference" }, { namespace: "app--999" },
      { access: { customerAccount: "READ_WRITE", storefront: "PUBLIC_READ" } }]) {
      const result = await define("blocked", "READ_WRITE", true, extra);
      assert.ok(result.userErrors.length);
    }
    for (const key of ["private", "missing"]) {
      const denied = await account(set, [{ ...id(key), type: "single_line_text_field", value: "test" }]);
      assert.equal(denied.userErrors[0].code, "APP_NOT_AUTHORIZED");
    }
  });

  test("the session binds reads and writes to one customer in one shop", async () => {
    await grant("color", "READ_WRITE", true);
    await grant("score", "READ_WRITE", true, { type: "number_integer", validations: [{ name: "max", value: "9" }] });
    const input = [{ ...id("color"), value: "green", compareDigest: null }, { ...id("score"), value: "8" }];
    assert.equal((await query(app, null, set, { input })).status, 401);
    const limited = await signIn(app, await newClient(world.db, world.shop.orgId), "limited@example.test", { scope: "openid" });
    assert.equal((await query(app, limited.tokens.access_token, set, { input })).status, 403);
    assert.equal((await account(set, Array(26).fill(input[0]))).userErrors[0].code, "INVALID");
    const first = await account(set, input);
    assert.deepEqual(first.userErrors, []);
    assert.deepEqual(first.metafields.map((field: { jsonValue: unknown }) => field.jsonValue), ["green", 8]);
    const read = await account(get);
    assert.deepEqual(read.metafield, first.metafields[0]);
    assert.deepEqual(read.metafields, [{ key: "score", jsonValue: 8 }, null, { key: "color", jsonValue: "green" }, { key: "color", jsonValue: "green" }]);
    const secondToken = (await signIn(app, await newClient(world.db, world.shop.orgId), "neighbour@example.test")).tokens.access_token;
    assert.equal((await account(get, [], secondToken)).metafield, null);
    for (const [action, variables] of [[set, input], [remove, [id("color")]]] as const) {
      assert.equal((await account(action, [...variables], secondToken)).userErrors[0].code, "INVALID");
    }
    const secondShop = await seedShop(world.db);
    const foreignToken = (await signIn(app, await newClient(world.db, secondShop.orgId), "reader@example.test")).tokens.access_token;
    const foreign = await account(get, [], foreignToken);
    assert.equal(foreign.metafield, null);
    assert.equal((await account(set, [{ ...input[0], ownerId: foreign.id }], foreignToken)).userErrors[0].code, "APP_NOT_AUTHORIZED");
    assert.equal((await account(remove, [{ ...id("color"), ownerId: "gid://shopify/Order/42" }])).userErrors[0].code, "DISALLOWED_OWNER_TYPE");
    assert.deepEqual((await account(get)).metafield, first.metafields[0]);
  });

  test("the batch rolls back on invalid values, missing permissions and stale preconditions", async () => {
    const before = (await account(get)).metafield;
    for (const [second, code] of [
      [{ ...id("score"), value: "10" }, "INVALID_VALUE"],
      [{ ...id("score"), value: "1", type: "single_line_text_field" }, "INVALID_TYPE"],
      [{ ...id("score"), value: "1", type: "unknown" }, "INVALID_TYPE"],
      [{ ...id("score"), value: "1", key: "?" }, "TOO_SHORT"],
      [{ ...id("private"), value: "denied" }, "APP_NOT_AUTHORIZED"],
      [{ ...id("score"), value: "7", compareDigest: null }, "STALE_OBJECT"],
      [{ ...id("score"), value: "7", compareDigest: "bad" }, "INVALID_COMPARE_DIGEST"],
    ] as const) {
      const result = await account(set, [{ ...id("color"), value: "blue" }, second]);
      assert.equal(result.metafields, null);
      assert.equal(result.userErrors[0].code, code);
      assert.equal(result.userErrors[0].elementIndex, 1);
      assert.deepEqual((await account(get)).metafield, before);
    }
    const race = await Promise.all(["blue", "red"].map((value) => account(set, [{ ...id("color"), value, compareDigest: before.compareDigest }])));
    assert.deepEqual(race.flatMap((result) => result.userErrors.map((error: { code: string }) => error.code)), ["STALE_OBJECT"]);
    assert.deepEqual((await account(get)).metafield, race.find((result) => result.metafields).metafields[0]);
  });

  test("read-only grants preserve reads, revocation hides values and deletion returns ordered nulls", async () => {
    await grant("color", "READ");
    assert.ok((await account(get)).metafield);
    assert.equal((await account(set, [{ ...id("color"), value: "red" }])).userErrors[0].code, "APP_NOT_AUTHORIZED");
    const denied = await account(remove, [id("score"), id("color")]);
    assert.equal(denied.userErrors[0].code, "METAFIELD_DELETE_FAILED");
    assert.equal((await account(get)).metafields[0].jsonValue, 8);
    await grant("color", "NONE");
    assert.equal((await account(get)).metafield, null);
    assert.equal((await account(remove, [id("color")])).userErrors[0].code, "METAFIELD_DELETE_FAILED");
    await grant("color", "READ_WRITE");
    assert.deepEqual((await account(remove, [id("color")])).deletedMetafields, [id("color")]);
    assert.deepEqual((await account(remove, [id("color"), id("score")])).deletedMetafields, [null, id("score")]);
    assert.deepEqual((await account(get)).metafields, [null, null, null, null]);
  });
});
