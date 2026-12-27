import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { customers, customerSegments, govRequests, metafieldDefinitions, metafields } from "../db/schema.ts";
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
      "customer_added_date = 2026-02-29", "last_order_date > -999999w", "first_order_date > -3x", "customer_email_domain = 'x@example.com'",
      "customer_language = 'English'", "metafields.custom.missing IS TRUE", "orders_placed MATCHES (count = 1, count = 2)",
      "orders_placed MATCHES (date BETWEEN -2m AND -10x)", "orders_placed MATCHES (amount >= 4.561)",
      "orders_placed MATCHES (count = 1.2)", "orders_placed MATCHES (date >= -3m,)", "orders_placed MATCHES (unknown = 2)",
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

  test("member pages, scoped statistics and membership evaluate active customers using the native rules", async () => {
    const orgId = w.shop.orgId;
    const people = await w.t.db.insert(customers).values([0, 1, 2].map(i => ({
      orgId, id: randomUUID(), legacyId: BigInt(2171 + i), email: `member-${i}@example.test`,
      tags: ["VIP Desk", ...(i === 2 ? ["VIP Redacted"] : [])], redactedAt: i === 2 ? new Date() : null,
    }))).returning();
    await w.t.pool.query(`insert into base.cm__orders (org_id, id, legacy_id, number, customer_id, currency, subtotal_minor, total_minor,
      stripe_amount_total_minor, financial_status, stripe_checkout_session_id, placed_at)
      values ($1, gen_random_uuid(), 3521, 3521, $2, 'CAD', 2035, 2035, 2035, 'paid', 'test_segment_order', now())`, [orgId, people[0].id]);
    const filter = "customer_tags CONTAINS 'VIP Desk'";
    const make = async (name: string, query: string) => (await gql(create, { name, query })).result.segment.id;
    const vip = await make("VIP Desk", filter);
    const firstPurchase = await make("First purchase", "amount_spent >= 20.35 AND number_of_orders = 1");
    const query = `query($id:ID,$after:String,$q:String){customerSegmentMembers(segmentId:$id,query:$q,sortKey:"amount_spent",reverse:true,first:1,after:$after){
      totalCount pageInfo { hasNextPage hasPreviousPage endCursor }
      edges { node { id defaultEmailAddress{emailAddress} numberOfOrders lastOrderId amountSpent{amount currencyCode} } }
      statistics { spend:attributeStatistics(attributeName:"amount_spent"){average sum}
        orders:attributeStatistics(attributeName:"number_of_orders"){average sum} }
    }}`;
    const first = (await gql(query, { id: vip })).customerSegmentMembers;
    assert.equal(first.totalCount, 2);
    assert.equal(first.pageInfo.hasNextPage, true);
    assert.deepEqual(first.statistics, { spend: { sum: 20.35, average: 10.175 }, orders: { sum: 1, average: 0.5 } });
    assert.deepEqual(first.edges[0].node, {
      id: "gid://shopify/CustomerSegmentMember/2171", defaultEmailAddress: { emailAddress: "member-0@example.test" },
      numberOfOrders: "1", lastOrderId: "gid://shopify/Order/3521", amountSpent: { amount: "20.35", currencyCode: "CAD" },
    });
    const next = (await gql(query, { q: filter, after: first.pageInfo.endCursor })).customerSegmentMembers;
    assert.equal(next.totalCount, 2);
    assert.equal(next.pageInfo.hasNextPage, false);
    assert.equal(next.pageInfo.hasPreviousPage, true);
    assert.equal(next.edges[0].node.id, "gid://shopify/CustomerSegmentMember/2172");
    assert.equal(next.edges[0].node.lastOrderId, null);
    assert.equal(next.edges[0].node.numberOfOrders, "0");
    assert.equal((await gql(query, { id: firstPurchase })).customerSegmentMembers.totalCount, 1);
    for (const q of ["amount_spent = 20.35", "amount_spent BETWEEN 20 AND 20.35", "amount_spent > 20 AND amount_spent < 21", "number_of_orders != 0"]) {
      assert.equal((await gql(query, { id: vip, q })).customerSegmentMembers.totalCount, 1, q);
    }
    for (const sortKey of ["first_order_date", "last_order_date", "number_of_orders", "created_at"]) {
      const reverse = await gql(`query($id:ID!,$sortKey:String!){customerSegmentMembers(segmentId:$id,last:1,sortKey:$sortKey){
        edges{node{id}} pageInfo{hasPreviousPage}
      }}`, { id: vip, sortKey });
      assert.equal(reverse.customerSegmentMembers.pageInfo.hasPreviousPage, true);
      if (sortKey !== "created_at") assert.equal(reverse.customerSegmentMembers.edges[0].node.id, first.edges[0].node.id);
    }
    const matches = `query($customerId:ID!,$segmentIds:[ID!]!){customerSegmentMembership(customerId:$customerId,segmentIds:$segmentIds){memberships{segmentId isMember}}}`;
    const segmentIds = [firstPurchase, vip, firstPurchase];
    assert.deepEqual((await gql(matches, { customerId: "gid://shopify/Customer/2172", segmentIds })).customerSegmentMembership.memberships,
      segmentIds.map((segmentId, index) => ({ segmentId, isMember: index === 1 })));
    for (const customerId of ["gid://shopify/Customer/2173", "gid://shopify/Order/2171"]) {
      assert.equal((await post(matches, { customerId, segmentIds })).errors[0].extensions.code, "BAD_USER_INPUT");
    }
    await w.t.pool.query("update base.cm__orders set currency='USD' where org_id=$1 and legacy_id=3521", [orgId]);
    assert.equal((await post(query, { id: vip })).errors[0].extensions.code, "BAD_USER_INPUT");
    assert.equal((await gql(query, { id: firstPurchase })).customerSegmentMembers.totalCount, 0);
    for (const bad of [{ q: "amount_spent >= NaN" }, { id: "gid://shopify/Order/1" }, { q: filter, after: "bogus" }]) {
      assert.equal((await post(query, bad)).errors[0].extensions.code, "BAD_USER_INPUT");
    }
  });

  test("segment discovery only advertises executable filters and suggestions from the current shop", async () => {
    const foreign = await seedShop(w.t.db);
    await w.t.db.insert(customers).values([w.shop.orgId, foreign.orgId, w.shop.orgId].map((orgId, i) => ({
      orgId, id: randomUUID(), legacyId: BigInt(2500 + i), email: `suggestion-${i}@example.test`, redactedAt: i === 2 ? new Date() : null,
      tags: i === 0 ? ["Counter Gold", "Counter Platinum"] : ["Counter Hidden"],
    })));
    const discovery = await gql(`{
      segmentFilters(first:20){nodes{__typename queryName ... on SegmentEventFilter{
        returnValueType parameters{queryName localizedName localizedDescription parameterType acceptsMultipleValues maxRange minRange optional}
      }}}
      segmentFilterSuggestions(search:"Customer tags", first:1){nodes{__typename queryName multiValue localizedName}}
      segmentValueSuggestions(filterQueryName:"customer_tags", search:"counter",first:1){nodes{queryName localizedValue} pageInfo{endCursor hasNextPage}}
    }`, {});
    assert.deepEqual(discovery.segmentFilters.nodes.map((f: Json) => f.queryName).sort(),
      ["amount_spent", "customer_added_date", "customer_email_domain", "customer_language", "customer_tags", "email_subscription_status",
        "first_order_date", "last_order_date", "number_of_orders", "orders_placed", "sms_subscription_status"]);
    const event = discovery.segmentFilters.nodes.find((f: Json) => f.queryName === "orders_placed");
    assert.equal(event.__typename, "SegmentEventFilter");
    assert.equal(event.returnValueType, "Boolean");
    assert.deepEqual(event.parameters.map((p: Json) => [p.queryName, p.parameterType, p.minRange, p.maxRange, p.optional, p.acceptsMultipleValues]), [
      ["count", "Integer", 0, null, true, false], ["amount", "Float", 0, null, true, false], ["sum_amount", "Float", 0, null, true, false],
      ["date", "Date", null, null, true, false],
    ]);
    assert.deepEqual(discovery.segmentFilterSuggestions.nodes, [{
      __typename: "SegmentAssociationFilter", queryName: "customer_tags", multiValue: true, localizedName: "Customer tags",
    }]);
    const values = discovery.segmentValueSuggestions;
    assert.deepEqual(values.nodes, [{ localizedValue: "Counter Gold", queryName: "Counter Gold" }]);
    assert.equal(values.pageInfo.hasNextPage, true);
    const next = await gql(`query($after:String!){segmentValueSuggestions(filterQueryName:"customer_tags",search:"counter",after:$after){nodes{queryName}}}`,
      { after: values.pageInfo.endCursor });
    assert.deepEqual(next.segmentValueSuggestions.nodes, [{ queryName: "Counter Platinum" }]);
    assert.equal((await post('{segmentFilterSuggestions(search:" ",first:1){nodes{queryName}}}', {})).errors[0].extensions.code, "BAD_REQUEST");
  });

  test("calendar days and order events use the selected timezone, typed parameters and a shared history", async () => {
    const orgId = w.shop.orgId;
    const [buyer] = await w.t.db.insert(customers).values([0, 1].map(i => ({
      orgId, id: randomUUID(), legacyId: BigInt(2570 + i), email: `timed-${i}@clock.test`, locale: i ? "fr" : "en-CA",
      createdAt: new Date("2024-03-01T02:30:00Z"),
    }))).returning();
    await w.t.pool.query(`insert into base.cm__orders (org_id, id, legacy_id, number, customer_id, currency, subtotal_minor, total_minor,
      stripe_amount_total_minor, financial_status, stripe_checkout_session_id, placed_at) values
      ($1, gen_random_uuid(), 3581, 3581, $2, 'CAD', 2035, 2035, 2035, 'paid', 'test_clock_order1', '2024-03-01T02:30Z'),
      ($1, gen_random_uuid(), 3582, 3582, $2, 'CAD', 1020, 1020, 1020, 'paid', 'test_clock_order2', '2024-03-01T03:30Z'),
      ($1, gen_random_uuid(), 3583, 3583, $2, 'CAD', 1510, 1510, 1510, 'paid', 'test_clock_order3', '2024-03-02T18:30Z')`,
      [orgId, buyer.id]);
    const count = async (q: string, tz = "UTC") => (await gql(`query($q:String!, $tz:String!){
      customerSegmentMembers(first:10, query:$q, timezone:$tz){totalCount}
    }`, { q: `customer_email_domain = 'CLOCK.test' AND (${q})`, tz })).customerSegmentMembers.totalCount;
    const calendar = "customer_added_date = 2024-02-29 AND first_order_date = 2024-02-29 AND last_order_date = 2024-03-02";
    assert.equal(await count(calendar, "America/Toronto"), 1);
    assert.equal(await count(calendar), 0);
    assert.equal(await count("last_order_date IS NULL AND first_order_date IS NULL"), 1);
    assert.equal(await count("customer_tags IS NULL AND email_subscription_status != 'SUBSCRIBED' AND sms_subscription_status != 'PENDING'"), 2);
    assert.equal(await count("customer_tags IS NOT NULL OR customer_language IS NULL"), 0);
    assert.equal(await count("customer_added_date BETWEEN 2024-03-01 AND today AND customer_language = 'en'"), 1);
    assert.equal(await count("customer_language != 'en-CA' AND orders_placed NOT MATCHES ()"), 1);
    assert.equal(await count("orders_placed MATCHES (amount >= 15.00, count = 2, sum_amount = 35.45)"), 1);
    const event = "orders_placed MATCHES (count = 2, sum_amount = 30.55, date BETWEEN 2024-02-28 AND 2024-03-01)";
    assert.equal(await count(event), 1);
    assert.equal(await count(event.replace("30.55", "30.56")), 0);
    assert.equal(await count("orders_placed MATCHES (date >= -1m)"), 0);
    const query = `customer_email_domain = 'clock.test' AND customer_language = 'en-CA' AND ${event} AND orders_placed NOT MATCHES (amount >= 50.00)`;
    const result = (await gql(create, { name: "Timed purchases", query })).result;
    assert.deepEqual(result.userErrors, []);
    assert.equal(result.segment.query, query);
    const check = await gql(`query($id:ID!){customerSegmentMembership(customerId:"gid://shopify/Customer/2570",segmentIds:[$id]){memberships{isMember}}}`, { id: result.segment.id });
    assert.deepEqual(check.customerSegmentMembership.memberships, [{ isMember: true }]);
    await w.t.pool.query("update base.cm__shops set iana_timezone='America/Toronto' where org_id=$1", [orgId]);
    const defaultZone = await gql(`query($q:String!){customerSegmentMembers(first:5,query:$q){totalCount}}`, { q: calendar });
    assert.equal(defaultZone.customerSegmentMembers.totalCount, 1);
    assert.equal((await post('{customerSegmentMembers(first:1,timezone:"Unknown/City",query:"customer_added_date = today"){totalCount}}', {})).errors[0].extensions.code, "BAD_USER_INPUT");
    const suggestions = await gql(`{
      dates:segmentValueSuggestions(filterQueryName:"orders_placed",functionParameterQueryName:"date",search:"yes"){nodes{queryName}}
      domains:segmentValueSuggestions(filterQueryName:"customer_email_domain",search:"yahoo"){nodes{queryName}}
      language:segmentValueSuggestions(filterQueryName:"customer_language",search:"en"){nodes{queryName}}
    }`, {});
    assert.deepEqual(suggestions.dates.nodes, [{ queryName: "yesterday" }]);
    assert.deepEqual(suggestions.domains.nodes, [{ queryName: "yahoo.com" }, { queryName: "yahoo.ca" }]);
    assert.deepEqual(suggestions.language.nodes, [{ queryName: "en-ca" }]);
  });

  test("Boolean customer metafields distinguish false, absent and inaccessible definitions", async () => {
    const orgId = w.shop.orgId;
    const foreign = await seedShop(w.t.db);
    const base = { orgId, namespace: "custom", ownerType: "CUSTOMER" as const, type: "boolean", name: "Rewards", key: "rewards" };
    await w.t.db.insert(metafieldDefinitions).values([base, { ...base, orgId: foreign.orgId, key: "other" },
      { ...base, namespace: "app--123" }, { ...base, key: "text", type: "single_line_text_field" }]
      .map((def, i) => ({ ...def, id: randomUUID(), legacyId: BigInt(880 + i) })));
    const users = await w.t.db.insert(customers).values([0, 1, 2].map(i => ({
      orgId, id: randomUUID(), legacyId: BigInt(2580 + i), email: `rewards-${i}@rewards.test`,
    }))).returning();
    await w.t.db.insert(metafields).values(["true", "false"].map((value, i) => ({
      orgId, ownerId: users[i].id, ownerType: base.ownerType, namespace: base.namespace, key: base.key, type: base.type,
      value, id: randomUUID(), legacyId: BigInt(890 + i),
    })));
    const name = "metafields.custom.rewards";
    const suggestions = await gql(`{
      segmentFilterSuggestions(search:"Rewards", first:5){nodes{__typename queryName localizedName multiValue}}
      segmentValueSuggestions(filterQueryName:"metafields.custom.rewards",search:"tr"){nodes{queryName}}
    }`, {});
    assert.deepEqual(suggestions.segmentFilterSuggestions.nodes, [{ __typename: "SegmentBooleanFilter", queryName: name, localizedName: "Rewards", multiValue: false }]);
    assert.deepEqual(suggestions.segmentValueSuggestions.nodes, [{ queryName: "TRUE" }]);
    for (const [op, ids] of [["TRUE", [2580]], ["FALSE", [2581]], ["NULL", [2582]], ["NOT NULL", [2580, 2581]]] as const) {
      const query = `customer_email_domain = 'rewards.test' AND ${name} IS ${op}`;
      const result = (await gql(create, { name: `Rewards ${op}`, query })).result;
      assert.deepEqual(result.userErrors, []);
      assert.equal(result.segment.query, query);
      const page = await gql(`query($id:ID!){customerSegmentMembers(segmentId:$id, first:5){edges{node{id}}}}`, { id: result.segment.id });
      assert.deepEqual(page.customerSegmentMembers.edges.map((e: Json) => e.node.id).sort(), ids.map(id => `gid://shopify/CustomerSegmentMember/${id}`));
    }
    for (const key of ["custom.other", "custom.text", "app--123.rewards"]) {
      const result = (await gql(create, { name: "Denied definition", query: `metafields.${key} IS NULL` })).result;
      assert.deepEqual(result.userErrors[0].field, ["query"]);
    }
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
    const audience = `{customerSegmentMembers(segmentId:"${id}",first:1){totalCount edges{node{id}}}}`;
    assert.equal(typeof (await gql(audience, {}, reader)).customerSegmentMembers.totalCount, "number");
    const [oldCustomer] = await w.t.db.insert(customers).values({
      orgId, id: randomUUID(), legacyId: 5518n, email: "window@example.test", tags: ["Old buyer"],
    }).returning();
    await w.t.pool.query(`insert into base.cm__orders (org_id, id, legacy_id, number, customer_id, currency, subtotal_minor, total_minor,
      stripe_amount_total_minor, financial_status, stripe_checkout_session_id, placed_at, created_at)
      values ($1, gen_random_uuid(), 5518, 5518, $2, 'CAD', 1200, 1200, 1200, 'paid', 'test_old_order', now()-interval '90 days', now()-interval '90 days')`,
      [orgId, oldCustomer.id]);
    const limited = `{customerSegmentMembers(query:"customer_tags CONTAINS 'Old buyer'", first:1){
      edges{node{lastOrderId numberOfOrders amountSpent{amount}}}
    }}`;
    assert.deepEqual((await gql(limited, {}, reader)).customerSegmentMembers.edges[0].node,
      { lastOrderId: null, numberOfOrders: "0", amountSpent: { amount: "0.0" } });
    assert.equal((await gql(limited, {})).customerSegmentMembers.edges[0].node.lastOrderId, "gid://shopify/Order/5518");
    const events = `{customerSegmentMembers(query:"customer_tags CONTAINS 'Old buyer' AND orders_placed MATCHES (count >= 1) AND first_order_date IS NOT NULL", first:1){totalCount}}`;
    assert.equal((await gql(events, {}, reader)).customerSegmentMembers.totalCount, 0);
    assert.equal((await gql(events, {})).customerSegmentMembers.totalCount, 1);
    for (const token of [agent, products]) {
      for (const query of [audience, "{segmentFilters(first:1){nodes{queryName}}}",
        '{segmentFilterSuggestions(first:1,search:"email"){nodes{queryName}}}',
        '{segmentValueSuggestions(filterQueryName:"customer_tags",search:"team"){nodes{queryName}}}',
        `{customerSegmentMembership(segmentIds:["${id}"],customerId:"gid://shopify/Customer/955"){memberships{isMember}}}`]) {
        assert.equal((await post(query, {}, token)).errors[0].extensions.code, "ACCESS_DENIED", query);
      }
      for (const query of [`{node(id:"${id}"){ ...on Segment{name} }}`, `{segment(id:"${id}"){query}}`, "{segments(first:1){nodes{name}}}", "{segmentsCount{count}}"]) {
        assert.equal((await post(query, {}, token)).errors[0].extensions.code, "ACCESS_DENIED", query);
      }
    }
    for (const token of [reader, agent, products]) {
      assert.equal((await post(remove, { id }, token)).errors[0].extensions.code, "ACCESS_DENIED");
    }
    const foreign = await seedShop(w.t.db);
    const outsider = (await createKey(w.t.db, { orgId: foreign.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    assert.equal((await post(audience, {}, outsider)).errors[0].extensions.code, "BAD_USER_INPUT");
    const result = await gql(read, { id }, outsider);
    assert.deepEqual(result, { node: null, segment: null, segments: { nodes: [] }, segmentsCount: { count: 0, precision: "EXACT" } });
    assert.equal((await gql(remove, { id }, outsider)).result.userErrors[0].code, "NOT_FOUND");
  });
});
