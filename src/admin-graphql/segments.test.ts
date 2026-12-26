import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { customers, customerSegments, govRequests } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type Json, type World } from "../subscriptions/test-support.ts";

const projection = "id name query createdAt creationDate lastEditDate";
const create = `mutation($name:String!,$query:String!){
  result:segmentCreate(name:$name,query:$query){segment{${projection}} userErrors{message field code}}
}`;
const edit = `mutation($id:ID!,$name:String,$query:String){
  result:segmentUpdate(id:$id,name:$name,query:$query){segment{${projection}} userErrors{message field code}}
}`;
const remove = "mutation($id:ID!){result:segmentDelete(id:$id){deletedSegmentId userErrors{code message}}}";
const read = `query($id:ID!){
  segment(id:$id){${projection}} node(id:$id){... on Segment{${projection}}}
  segments(first:2,query:"name:Field*",sortKey:LAST_EDIT_DATE){nodes{id}} segmentsCount(limit:0){count precision}
}`;

describe("Admin saved customer segments", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqlsegments", { adminBucketSize: 10000 });
  });
  after(async () => {
    restore();
    await w.t.drop();
  });
  async function post(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return await res.json() as Json;
  }
  async function gql(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }

  test("saved filters round trip and select exactly the intended native segment members", async () => {
    const orgId = w.shop.orgId;
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    await w.t.db.insert(customers).values(ids.map((id, i) => ({
      orgId, id, legacyId: BigInt(955 + i), email: `synthetic-${i}@example.test`,
      tags: i === 2 ? ["Other"] : ["Field team"], acceptsMarketing: i !== 1,
    })));
    const query = "customer_tags CONTAINS 'Field team' AND (email_subscription_status = 'SUBSCRIBED' OR sms_subscription_status = 'SUBSCRIBED') AND number_of_orders = 0 AND amount_spent <= 10.25";
    const input = { name: "Field readers", query };
    const made = (await gql(create, input, ADMIN_TOKEN, "field-segment")).result;
    assert.deepEqual(made.userErrors, []);
    assert.equal(made.segment.query, query);
    assert.deepEqual((await gql(create, input, ADMIN_TOKEN, "field-segment")).result, made);
    const { id } = made.segment;
    const result = await gql(read, { id });
    assert.deepEqual(result.segment, made.segment);
    assert.deepEqual(result.node, made.segment);
    assert.deepEqual(result.segments.nodes, [{ id }]);
    assert.deepEqual(result.segmentsCount, { count: 0, precision: "AT_LEAST" });
    const [stored] = await w.t.db.select().from(customerSegments).where(and(eq(customerSegments.orgId, orgId), eq(customerSegments.name, input.name)));
    assert.deepEqual((stored.queryAst as Json).predicates[3], { field: "amount_spent_minor", op: "lte", value: "1025" });
    const members = async () => {
      const response = await w.admin(`/customer-segments/${stored.id}/members`, {}, "GET");
      assert.equal(response.status, 200);
      return (await response.json() as Json).customers.map((c: Json) => c.id);
    };
    assert.deepEqual(await members(), [ids[0]]);
    const changed = { id, query: "customer_tags CONTAINS 'Field team' AND email_subscription_status = 'NOT_SUBSCRIBED' AND number_of_orders < 1" };
    const updated = (await gql(edit, changed, ADMIN_TOKEN, "rename-field")).result;
    assert.deepEqual(updated.userErrors, []);
    assert.equal(updated.segment.query, changed.query.replace("< 1", "<= 0"));
    assert.deepEqual((await gql(edit, changed, ADMIN_TOKEN, "rename-field")).result, updated);
    assert.deepEqual(await members(), [ids[1]]);
    const reread = (await gql(edit, { id, query: updated.segment.query })).result;
    assert.equal(reread.segment.query, updated.segment.query);
    assert.deepEqual(await members(), [ids[1]]);
    for (let retry = 0; retry < 2; retry++) {
      assert.deepEqual((await gql(remove, { id }, ADMIN_TOKEN, "delete-field")).result, { deletedSegmentId: id, userErrors: [] });
    }
    assert.equal((await gql(read, { id })).segment, null);
  });

  test("invalid expressions never reach governance and unsupported native queries never masquerade as valid filters", async () => {
    const requests = () => w.t.db.select({ id: govRequests.id }).from(govRequests).where(eq(govRequests.orgId, w.shop.orgId));
    const before = await requests();
    for (const query of ["", "number_of_orders = 0 trailing", "number_of_orders <= 1.1", "number_of_orders < 9007199254740993", "amount_spent >= 1.234",
      "email_subscription_status = 'UNKNOWN'", "customer_tags CONTAINS 'open", "unknown = 1",
      "customer_tags CONTAINS 'ok' OR (number_of_orders > 1", "number_of_orders = 0 OR true",
      Array(21).fill("number_of_orders = 0").join(" OR ")]) {
      const failed = (await gql(create, { name: "Rejected", query })).result;
      assert.equal(failed.segment, null);
      assert.deepEqual(failed.userErrors[0].field, ["query"], query);
    }
    assert.deepEqual(await requests(), before);
    const [native] = await w.t.db.insert(customerSegments).values({
      orgId: w.shop.orgId, name: "Private search", queryAst: { combinator: "all", predicates: [{ field: "search", op: "contains", value: "synthetic" }] },
    }).returning();
    const response = await post("query($id:ID!){segment(id:$id){query}}", { id: `gid://shopify/Segment/${native.legacyId}` });
    assert.equal(response.errors[0].extensions.code, "UNSUPPORTED_SEGMENT_QUERY");
    assert.equal(response.data.segment, null);
  });

  test("both customer permissions and personal access are required across nodes, lists, counts and writes", async () => {
    const orgId = w.shop.orgId;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Install" });
    const agent = (await createKey(w.t.db, { orgId, kind: "agent", display: "Agent", onBehalfOf: owner.id })).key;
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const result = await installApp(tx, orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
      return result.token!.token;
    });
    const writer = await install("Writer", ["write_customers"]);
    const reader = await install("Reader", ["read_customers"]);
    const products = await install("Products", ["write_products"]);
    const input = { name: "Field contacts", query: "customer_tags NOT CONTAINS 'staff'" };
    const made = (await gql(create, input, writer)).result;
    assert.deepEqual(made.userErrors, []);
    const { id } = made.segment;
    assert.equal((await gql(read, { id }, reader)).node.query, input.query);
    for (const token of [agent, products]) {
      for (const query of [`{node(id:"${id}"){ ...on Segment{name} }}`, `{segment(id:"${id}"){query}}`, "{segments(first:1){nodes{name}}}", "{segmentsCount{count}}"]) {
        assert.equal((await post(query, {}, token)).errors[0].extensions.code, "ACCESS_DENIED", query);
      }
    }
    for (const token of [reader, agent, products]) {
      assert.equal((await post(remove, { id }, token)).errors[0].extensions.code, "ACCESS_DENIED");
    }
    const foreign = await seedShop(w.t.db);
    const outsider = (await createKey(w.t.db, { orgId: foreign.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    const result = await gql(read, { id }, outsider);
    assert.deepEqual(result, { node: null, segment: null, segments: { nodes: [] }, segmentsCount: { count: 0, precision: "EXACT" } });
    assert.equal((await gql(remove, { id }, outsider)).result.userErrors[0].code, "NOT_FOUND");
  });
});
