import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "../governance/keys.ts";
import { depthWorld, type DepthWorld } from "./depth-support.ts";
import { parseQueryAst } from "./segments.ts";

const rule = (field: string, op: string, value: unknown) => ({ field, op, value });
const all = (...predicates: unknown[]) => ({ combinator: "all", predicates });
const any = (...predicates: unknown[]) => ({ combinator: "any", predicates });
const vip = rule("tag", "has", "vip");
const path = "/customer-segments";

test("only bounded groups with known fields, exact operators and typed values are accepted", () => {
  const ten = all(...Array(10).fill(vip));
  assert.deepEqual(parseQueryAst(all(ten, ten)), all(ten, ten));
  for (const invalid of [
    null, vip, all(), any(null), { ...all(vip), combinator: "or" }, { ...all(vip), sql: "true" },
    all({ ...vip, extra: 1 }), all(ten, ten, vip), all(any(all(any(all(vip))))),
    all(rule("unknown", "eq", 1)), all(rule("tag", "like", "vip")), all(rule("search", "contains", " ")),
    all(rule("email_marketing_state", "in", ["unknown"])), all(rule("sms_marketing_state", "in", ["pending"])),
    all(rule("orders_placed", "matches", [rule("count", "eq", -1)])),
    all(rule("orders_placed", "matches", [rule("date", "between", ["today", "2026-02-29"])])),
    all(rule("orders_placed", "matches", [rule("amount", "eq", "9223372036854775808")])),
    all(rule("customer_metafield", "eq", { namespace: "app--123", key: "private", boolean: true })),
    all(rule("customer_metafield", "ne", { namespace: "custom", key: "flag", boolean: true })),
    all(rule("first_order_date", "eq", "-10000y")), all(rule("last_order_date", "gte", null)),
    all(rule("orders_count", "gte", -1)), all(rule("orders_count", "eq", 0.5)), all(rule("tax_exempt", "eq", "false")),
    all(rule("amount_spent_minor", "gte", "1.99")), all(rule("amount_spent_minor", "lte", Number.MAX_SAFE_INTEGER + 1)),
    all(rule("country_code", "eq", "ZZ")), all(rule("created_before", "eq", "2026-02-30T00:00:00Z")),
  ]) assert.throws(() => parseQueryAst(invalid), /queryAst/);
});

describe("org-wide customer segments", () => {
  let d: DepthWorld;
  let ada: string;
  before(async () => {
    d = await depthWorld("segments");
    ada = (await d.customer({
      firstName: "Ada", lastName: "Example", tags: ["vip"], taxExempt: true,
      emailMarketingConsent: { marketingState: "SUBSCRIBED" }, source: "admin",
    })).id;
    const address = await d.api("POST", `/customers/${ada}/addresses`, {
      address: { address1: "1 Main St", city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K1A 0B1" },
    });
    assert.equal(address.status, 201, address.text);
    await d.customer({ tags: ["vip"] });
    await d.customer({ tags: ["vip"] }, d.apiB);
    await d.rows("update base.cm__shops set currency='USD' where org_id=$1", [d.orgA]);
    await d.order(ada);
    await d.order(ada);
    const cancelled = await d.order(ada);
    await d.rows("update base.cm__orders set status='cancelled', cancelled_at=now() where id=$1", [cancelled]);
  });
  after(async () => { await d?.drop(); });

  const preview = async (queryAst: unknown, query = "") => {
    const r = await d.api("POST", path + "/preview" + query, { queryAst });
    assert.equal(r.status, 200, r.text);
    return r.body;
  };

  test("nested SQL predicates use default country, consent and only non-cancelled orders", async () => {
    const result = await preview(all(
      vip, rule("orders_count", "eq", 2), rule("amount_spent_minor", "gte", "2000"), rule("amount_spent_minor", "lte", 2000),
      rule("last_order_days_ago", "lte", 0), rule("country_code", "eq", "ca"), rule("tax_exempt", "eq", true),
      rule("email_marketing_state", "in", ["subscribed", "pending"]), rule("sms_marketing_state", "eq", "not_subscribed"),
      rule("created_after", "eq", "2000-01-01T00:00:00Z"), rule("created_before", "eq", "2999-01-01T00:00:00Z"),
      any(rule("tag", "not_has", "vip"), rule("search", "contains", "ADA ex")),
    ));
    assert.equal(result.total, 1);
    assert.equal(result.customers[0].id, ada);
    assert.equal(result.customers[0].ordersCount, 2);
    assert.equal(result.customers[0].totalSpentMinor, "2000");
    assert.equal((await preview(all(vip, rule("orders_count", "eq", 0), rule("amount_spent_minor", "lte", 0)))).total, 1);
    assert.equal((await preview(all(rule("amount_spent_minor", "gte", "9007199254740993")))).total, 0);
    for (const term of ["%", "_", "' OR TRUE --"]) assert.equal((await preview(all(rule("search", "contains", term)))).total, 0);
    assert.equal((await d.api("POST", path + "/preview", { queryAst: all(rule("tag", "raw", "true")) })).status, 400);
  });

  test("native order events share the cancellation policy, calendar days and converted totals", async () => {
    const event = rule("orders_placed", "matches", [
      rule("count", "eq", 2), rule("sum_amount", "eq", "2000"), rule("amount", "eq", "1000"), rule("date", "between", ["-1w", "today"]),
    ]);
    const result = await preview(all(vip, event, rule("last_order_date", "gte", "yesterday"), rule("first_order_date", "lte", "today")));
    assert.deepEqual(result.customers.map((c: { id: string }) => c.id), [ada]);
    assert.equal((await preview(all(vip, rule("orders_placed", "not_matches", [])))).total, 1);
    assert.equal((await preview(all(vip, rule("last_order_date", "eq", null)))).total, 1);
  });

  test("an unknown currency conversion is distinct from zero spend", async () => {
    const customer = await d.customer({ tags: ["international"] });
    const order = await d.order(customer.id);
    await d.rows("update base.cm__orders set currency='CAD' where id=$1", [order]);
    const tag = rule("tag", "has", "international");
    assert.equal((await preview(all(tag))).customers[0].totalSpentMinor, null);
    assert.equal((await preview(all(tag, rule("amount_spent_minor", "lte", 0)))).total, 0);
    const spend = [rule("sum_amount", "gte", "750")];
    for (const op of ["matches", "not_matches"]) {
      assert.equal((await preview(all(tag, rule("orders_placed", op, spend)))).total, 0);
    }
    await d.rows("update base.cm__orders set shop_currency='USD', shop_subtotal_minor=750, shop_discount_minor=0, shop_shipping_minor=0, shop_tax_minor=0, shop_total_minor=750 where id=$1", [order]);
    assert.equal((await preview(all(tag))).customers[0].totalSpentMinor, "750");
    assert.equal((await preview(all(tag, rule("orders_placed", "matches", spend)))).total, 1);
  });

  test("governed CRUD is tenant scoped, checks versions and emits once per successful change", async () => {
    const input = { name: " VIP ", description: "Customers", queryAst: all(vip) };
    const created = await d.api("POST", path, input);
    assert.equal(created.status, 201, created.text);
    const { id, version, name } = created.body.segment;
    const item = path + "/" + id;
    assert.equal(name, "VIP");
    assert.equal(version, 1);
    assert.equal((await d.api("POST", path, { ...input, name: "vip" })).status, 409);
    assert.equal((await d.apiB("GET", item)).status, 404);
    assert.equal((await d.apiB("GET", item + "/members")).status, 404);
    assert.equal((await d.apiB("DELETE", item, { expectedVersion: 1 })).status, 404);
    assert.deepEqual((await d.apiB("GET", path)).body.segments, []);
    assert.deepEqual((await d.api("GET", path)).body.segments, [created.body.segment]);
    const pages = await Promise.all([0, 1, 2].map(async offset => (await d.api("GET", item + "/members?first=1&offset=" + offset)).body));
    assert.deepEqual(pages.map(p => p.total), [2, 2, 2]);
    assert.notEqual(pages[0].customers[0].id, pages[1].customers[0].id);
    assert.deepEqual(pages[2].customers, []);
    const patch = { expectedVersion: 1, description: null, queryAst: all(vip, rule("orders_count", "gte", 1)) };
    const updated = await d.api("PATCH", item, patch);
    assert.equal(updated.status, 200, updated.text);
    assert.deepEqual((await d.api("GET", item)).body.segment, updated.body.segment);
    assert.equal(updated.body.segment.version, 2);
    assert.equal(updated.body.segment.description, null);
    assert.equal((await d.api("GET", item + "/members")).body.total, 1);
    const another = await d.customer({ tags: ["vip"] });
    await d.order(another.id);
    assert.equal((await d.api("GET", item + "/members")).body.total, 2);
    await d.rows("update base.cm__customers set tags='{}' where id=$1", [another.id]);
    assert.equal((await d.api("PATCH", item, patch)).status, 409);
    assert.equal((await d.api("DELETE", item, { expectedVersion: 1 })).status, 409);
    assert.equal((await d.api("DELETE", item, { expectedVersion: 2 })).status, 200);
    assert.equal((await d.api("GET", item)).status, 404);
    for (const op of ["create", "update", "delete"]) {
      assert.deepEqual((await d.outboxTopics(d.orgA, "customer_segments/" + op)).map(e => e.payload.id), [id]);
    }
  });

  test("keys without customer_pii cannot read identities or test a guessed name", async () => {
    const person = await createKey(d.w.t.db, { orgId: d.orgA, kind: "person", display: "Owner", role: "owner" });
    const agent = await createKey(d.w.t.db, { orgId: d.orgA, kind: "agent", display: "Agent", onBehalfOf: person.id });
    const search = rule("search", "contains", "Ada");
    const queryAst = any(vip, search);
    const created = await d.api("POST", path, { name: "Selected", description: "Ada", queryAst });
    const item = path + "/" + created.body.segment.id;
    const detail = (await d.call(d.orgA, agent.key, "GET", item)).body.segment;
    const list = (await d.call(d.orgA, agent.key, "GET", path)).body.segments;
    for (const segment of [detail, list.find((s: { id: string }) => s.id === created.body.segment.id)]) {
      assert.equal(segment.name, null);
      assert.equal(segment.description, null);
      assert.equal(segment.queryAst, null);
    }
    for (const r of [
      await d.call(d.orgA, agent.key, "GET", item + "/members?redacted=false"),
      await d.call(d.orgA, agent.key, "POST", path + "/preview", { queryAst }),
    ]) {
      assert.equal(r.body.total, 2);
      for (const c of r.body.customers) {
        assert.ok(c.id);
        for (const key of ["email", "firstName", "lastName", "note"]) assert.equal(c[key], null);
      }
    }
    for (const condition of [search, rule("customer_email_domain", "ne", null), rule("customer_language", "eq", null)]) {
      assert.equal((await d.call(d.orgA, agent.key, "POST", path + "/preview", { queryAst: all(condition) })).body.total, 0);
    }
  });
});
