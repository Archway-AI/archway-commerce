import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type World, type Json } from "../subscriptions/test-support.ts";

describe("Admin GraphQL completed job queries", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("job_query", { adminBucketSize: 10_000 });
  });
  after(async () => { restore(); await w.t.drop(); });

  async function call(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as Json;
    return { ...body, request: response.headers.get("x-governance-request") } as Json;
  }

  async function ok(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const body = await call(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    if (body.data.result) assert.deepEqual(body.data.result.userErrors, []);
    return body.data;
  }

  async function create(code: string) {
    const data = await ok(`mutation($input: DiscountCodeBasicInput!) {
      result: discountCodeBasicCreate(basicCodeDiscount:$input) { codeDiscountNode { id } userErrors { message } }
    }`, { input: { code, title: "Spring", startsAt: "2026-01-01T00:00:00Z", customerGets: { value: { percentage: 0.25 } } } });
    return data.result.codeDiscountNode.id;
  }

  test("a redeem-code deletion returns one pollable job on replay and queries read the current codes", async () => {
    const id = await create("JOB");
    const add = `mutation($id:ID!) {
      result: discountRedeemCodeBulkAdd(discountId:$id, codes:[{code:"JOB-EXTRA"}]) {
        bulkCreation { codes(first:1) { nodes { discountRedeemCode { id } } } } userErrors { message }
      }
    }`;
    const added = await ok(add, { id });
    const code = added.result.bulkCreation.codes.nodes[0].discountRedeemCode.id;
    const job = `id done query { matches: discountCodesCount(query:"code:JOB-EXTRA") { count } }`;
    const remove = `mutation($id:ID!,$code:ID!) {
      result: discountCodeRedeemCodeBulkDelete(discountId:$id, ids:[$code]) { job { ${job} } userErrors { message } }
    }`;
    const key = crypto.randomUUID();
    const first = (await ok(remove, { id, code }, ADMIN_TOKEN, key)).result.job;
    assert.equal(first.done, true);
    assert.equal(first.query.matches.count, 0);
    assert.deepEqual((await ok(remove, { id, code }, ADMIN_TOKEN, key)).result.job, first);
    const poll = `query($id:ID!) { job(id:$id) { ${job} } }`;
    assert.deepEqual((await ok(poll, { id: first.id })).job, first);
    const other = await seedShop(w.t.db);
    const foreign = testKey("jobs-foreign-shop");
    await seedKey(w.t.db, other.orgId, foreign);
    assert.equal((await ok(poll, { id: first.id }, foreign)).job, null);
    await ok(add, { id });
    assert.equal((await ok(poll, { id: first.id })).job.query.matches.count, 1);
  });

  test("a batch receipt keeps its owner and its nested fields enforce the app's own scopes", async () => {
    const id = await create("JOB-SCOPES");
    const token = await withTx(w.t.db, async tx => {
      const scopes = ["write_discounts"];
      const app = await createApp(tx, w.shop.orgId, { title: "Jobs", kind: "custom", scopes }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const submit = `mutation($id:ID!) {
      result: discountBulkTagsAdd(ids:[$id],tags:["tagged"]) {
        job { id query { discountTags(first:1) { nodes } } } userErrors { code message }
      }
    }`;
    const key = crypto.randomUUID();
    const pending = await call(submit, { id }, token, key);
    assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.equal(pending.data.result.job, null);
    assert.ok(pending.request);
    const receipt = `gid://shopify/Job/${pending.request}`;
    assert.equal((await ok("query($id:ID!) { job(id:$id) { query { discountTags(first:1) { nodes } } } }", { id: receipt }, token)).job, null);
    assert.equal((await w.admin(`/approvals/${pending.request}/approve`)).status, 200);
    const batch = await ok(submit, { id }, token, key);
    assert.equal(batch.result.job.id, receipt);
    assert.deepEqual(batch.result.job.query.discountTags.nodes, ["tagged"]);
    const poll = `query($id:ID!) { job(id:$id) { id query { denied: product(id:"gid://shopify/Product/100") { id } } } }`;
    const variables = { id: batch.result.job.id };
    const denied = await call(poll, variables, token);
    assert.deepEqual(denied.errors[0].path, ["job", "query", "denied"]);
    assert.equal(denied.errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal(denied.data.job.query.denied, null);
    assert.equal((await ok(poll, variables)).job, null);
  });

  test("each job in a serial mutation reads state at its own completion", async () => {
    const id = await create("JOB-SERIAL");
    const data = await ok(`mutation($id:ID!) {
      added: discountBulkTagsAdd(ids:[$id],tags:["serial"]) { job { ...Receipt } userErrors { message } }
      removed: discountBulkTagsRemove(ids:[$id],tags:["serial"]) { job { ...Receipt } userErrors { message } }
    }
    fragment Receipt on Job {
      id
      firstRead:query { discountTags(first:10) { nodes } }
      secondRead:query { discountTags(first:10) { nodes } }
    }`, { id });
    assert.deepEqual(data.added.userErrors, []);
    assert.deepEqual(data.removed.userErrors, []);
    assert.notEqual(data.added.job.id, data.removed.job.id);
    for (const read of ["firstRead", "secondRead"]) {
      assert.ok(data.added.job[read].discountTags.nodes.includes("serial"));
      assert.ok(!data.removed.job[read].discountTags.nodes.includes("serial"));
    }
  });

  test("job reads count nested aliases and fragments once per response path, including in a mutation", async () => {
    const id = await create("JOB-BUDGET");
    const requests = `fragment Nodes on QueryRoot { nodes(ids:$ids) { id } }`;
    const ids = Array(126).fill("gid://shopify/Product/100");
    const mutation = `mutation($id:ID!,$ids:[ID!]!) {
      result: discountCodeBulkDeactivate(ids:[$id]) { job { a:query { ...Nodes } b:query { ...Nodes } } }
    } ${requests}`;
    const over = await call(mutation, { id, ids });
    assert.equal(over.errors?.[0].extensions.code, "MAX_INPUT_SIZE_EXCEEDED");
    assert.equal(over.data, undefined);
    const selected = await ok(`query($id:ID!) { discountNode(id:$id) { discount { ... on DiscountCodeBasic { status } } } }`,
      { id: id.replace("/DiscountCodeNode/", "/DiscountNode/") });
    assert.equal(selected.discountNode.discount.status, "ACTIVE");
    const query = `query($ids:[ID!]!, $include:Boolean!) {
      ...Nodes
      job(id:"gid://shopify/Job/1") { query { ...Nodes } query { ...Nodes } }
      other:job(id:"gid://shopify/Job/2") @include(if:$include) { query { ...Nodes } }
    } ${requests}`;
    const at = await call(query, { ids: ids.slice(1), include: false });
    assert.equal(at.errors, undefined, JSON.stringify(at.errors));
    assert.equal(at.data.nodes.length, 125);
    assert.equal((await call(query, { ids: ids.slice(1), include: true })).errors[0].extensions.code, "MAX_INPUT_SIZE_EXCEEDED");
    const nested = `query($ids:[ID!]!){ job(id:"gid://shopify/Job/1") { query { nodes(ids:$ids) { id } } } }`;
    const expensive = `query($ids:[ID!]!){ job(id:"gid://shopify/Job/1") { query { nodes(ids:$ids) {
      ... on Product { variants(first:10) { nodes { id } } }
    } } } }`;
    assert.equal((await call(expensive, { ids })).errors[0].extensions.code, "MAX_COST_EXCEEDED");
    const cost = await call(nested, { ids: ids.slice(0, 2) });
    assert.equal(cost.extensions.cost.requestedQueryCost, 4);
    assert.equal(cost.extensions.cost.actualQueryCost, 1);
  });
});
