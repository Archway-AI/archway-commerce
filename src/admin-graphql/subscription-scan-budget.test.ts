// WAVE-B6-SUB-CONTRACT-SCAN: a read of one contract, of one customer's contracts or of a page of the shop's contracts must not read every contract of
// the shop. On staging, subscriptionContract(id) { lines } read all ~1 100 of a shop's contracts per call: findContract scanned them to find one, and
// each contract's lines scanned them again for the catalogue ids of every line in the shop. Here one shop holds 240 contracts over 12 customers; each
// read's statements against cm__subscription_contracts are run again under EXPLAIN ANALYZE and the rows their scans took are counted.
//
// The pages must also stay what they were: every page below is checked against the shop's rows filtered, sorted and sliced in memory the way the
// Admin API did before (paginate over the sorted list), cursors and pageInfo included.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { asc, eq } from "drizzle-orm";
import pg from "pg";
import { customers, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";
import { paginate } from "./paging.ts";
import type { PageArgs } from "./paging.ts";
import { evalSearch, matchDate, matchId, matchText, parseSearchQuery } from "./search.ts";

const CONTRACTS = 240, CUSTOMERS = 12;
const TABLE = "cm__subscription_contracts";

type PlanNode = { "Relation Name"?: string; "Actual Rows": number; "Actual Loops": number; "Rows Removed by Filter"?: number; "Rows Removed by Index Recheck"?: number; Plans?: PlanNode[] };
type Row = typeof subscriptionContracts.$inferSelect;

/** Rows the scans of `table` in the plan took out of it, over all their loops. */
function rowsRead(node: PlanNode, table: string): number {
  const own = node["Relation Name"] === table ? (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Index Recheck"] ?? 0)) * node["Actual Loops"] : 0;
  return own + (node.Plans ?? []).reduce((n, child) => n + rowsRead(child, table), 0);
}

// The contract search and sorts as the Admin API applied them in memory before the pages were read in SQL: the oracle every page is held to.
const byLegacyId = (a: Row, b: Row) => (a.legacyId < b.legacyId ? -1 : a.legacyId > b.legacyId ? 1 : 0);
const SORTS: Record<string, (a: Row, b: Row) => number> = {
  CREATED_AT: (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  UPDATED_AT: (a, b) => a.updatedAt.getTime() - b.updatedAt.getTime(),
  STATUS: (a, b) => a.status.localeCompare(b.status),
  ID: byLegacyId,
};
/** `defaultSort`: the sort the field takes when none is given; QueryRoot.subscriptionContracts defaults to CREATED_AT, Customer's has no sortKey. */
function expectedPage(all: Row[], args: PageArgs & { query?: string; sortKey?: string }, defaultSort = "CREATED_AT") {
  const expr = parseSearchQuery(args.query);
  const rows = all.filter((c) => evalSearch(expr, c, (item, field, op, value, prefix) => {
    if (field === "id") return matchId(item.legacyId, item.id, value, "SubscriptionContract");
    if (field === "status") return matchText(item.status, value, prefix, true);
    if (field === "created_at") return matchDate(item.createdAt, op, value);
    if (field === "updated_at") return matchDate(item.updatedAt, op, value);
    if (field === "last_billing_attempt_error_type") return matchText(item.lastBillingError ? "payment_error" : null, value, prefix, true);
    return false;
  }, (item, value, prefix) => matchText(item.status, value, prefix, true)));
  const sort = SORTS[args.sortKey ?? defaultSort] ?? SORTS.ID;
  rows.sort((a, b) => sort(a, b) || byLegacyId(a, b));
  const page = paginate("SubscriptionContract", rows, (c) => String(c.legacyId), args, (c) => ({ id: `gid://shopify/SubscriptionContract/${c.legacyId}` }));
  return { edges: page.edges, pageInfo: page.pageInfo };
}

describe("Admin GraphQL subscription contracts read only the contracts asked for", () => {
  let w: World;
  let restoreLog: () => void;
  let all: Row[];
  let target: Row;
  let customerGid: string;
  let customerCount: number;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subscan", { flatShippingMinor: 0n, adminBucketSize: 100_000_000 });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "scan@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "scan@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const [seed] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    const org = w.shop.orgId;
    // Customers and contracts copied from the ones the checkout made. Times share milliseconds in pairs (apart by microseconds) so a sort by
    // created_at or updated_at has ties that only the legacy id breaks, as it does in memory where a Date keeps whole milliseconds.
    await w.t.pool.query(`insert into base.cm__customers select (jsonb_populate_record(null::base.cm__customers, to_jsonb(c) || jsonb_build_object(
        'id', gen_random_uuid(), 'legacy_id', 900000 + g, 'email', 'scan' || g || '@example.com', 'shopify_id', null))).*
      from base.cm__customers c, generate_series(1, $3::int - 1) g where c.org_id = $1 and c.id = $2`, [org, seed.customerId, CUSTOMERS]);
    await w.t.pool.query(`with people as (select id, row_number() over (order by legacy_id) - 1 as n from base.cm__customers where org_id = $1 and (id = $2 or legacy_id >= 900000))
      insert into base.cm__subscription_contracts select (jsonb_populate_record(null::base.cm__subscription_contracts, to_jsonb(s) || jsonb_build_object(
        'id', gen_random_uuid(), 'legacy_id', 700000 + g * 7 % 1009, 'stripe_subscription_id', 'sub_scan_' || g, 'provider_subscription_id', 'sub_scan_' || g,
        'customer_id', (select id from people where n = g % $4),
        'status', (array['active','paused','cancelled','active','failed'])[1 + g % 5],
        'last_billing_error', case when g % 3 = 0 then 'card_declined' else null end,
        'created_at', timestamptz '2026-01-01 00:00:00+00' + ((g * 37 % 101) / 2) * interval '1 millisecond' + (g % 2) * interval '1 microsecond',
        'updated_at', timestamptz '2026-06-01 00:00:00+00' + (g % 17) * interval '1 hour'))).*
      from base.cm__subscription_contracts s, generate_series(1, $5::int - 1) g where s.org_id = $1 and s.id = $3`,
    [org, seed.customerId, seed.id, CUSTOMERS, CONTRACTS]);
    await w.t.pool.query("analyze base.cm__subscription_contracts, base.cm__customers");
    all = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, org)).orderBy(asc(subscriptionContracts.legacyId));
    assert.equal(all.length, CONTRACTS);
    target = all[117];
    const [customer] = await w.t.db.select().from(customers).where(eq(customers.id, target.customerId));
    customerGid = `gid://shopify/Customer/${customer.legacyId}`;
    customerCount = all.filter((c) => c.customerId === target.customerId).length;
    assert.ok(customerCount > 5 && customerCount < CONTRACTS / 5);
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  /** The answer to an Admin GraphQL read, with every SELECT it sent. */
  async function read(document: string, variables: Json = {}) {
    const sent: { text: string; values: unknown[] }[] = [];
    const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    (pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: unknown, ...args: unknown[]) {
      const first = args[0] as string | { text: string; values?: unknown[] };
      const text = typeof first === "string" ? first : first.text;
      const values = (typeof first === "string" ? args[1] : (first.values ?? args[1])) as unknown;
      if (/^\s*(select|with|\()/i.test(text)) sent.push({ text, values: Array.isArray(values) ? values : [] });
      return original.apply(this, args);
    };
    let data: any;
    try {
      const res = await w.app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { data?: any; errors?: any[] };
      assert.equal(body.errors, undefined, JSON.stringify(body.errors));
      data = body.data;
    } finally { pg.Client.prototype.query = original as typeof pg.Client.prototype.query; }
    return { data, sent };
  }

  /** For each statement against the contracts, by EXPLAIN ANALYZE: the rows its scans took from the table, and the rows it returned. */
  async function contractStatements(sent: { text: string; values: unknown[] }[]) {
    const out: { scanned: number; returned: number }[] = [];
    for (const s of sent.filter((x) => x.text.includes(`"${TABLE}"`))) {
      const { rows } = await w.t.pool.query(`explain (analyze, format json) ${s.text}`, s.values);
      const plan = (rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0].Plan;
      out.push({ scanned: rowsRead(plan, TABLE), returned: plan["Actual Rows"] });
    }
    return out;
  }
  const contractRowsRead = async (sent: { text: string; values: unknown[] }[]) => (await contractStatements(sent)).map((x) => x.scanned);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  test("subscriptionContract(id) with its lines and discounts reads the one contract, and its catalogue ids once", async () => {
    for (const id of [`gid://shopify/SubscriptionContract/${target.legacyId}`, `gid://shopify/SubscriptionContract/${target.id}`]) {
      const { data, sent } = await read(`query($id: ID!) { subscriptionContract(id: $id) { id
        lines(first: 10) { nodes { id variantId productId sellingPlanId } }
        discounts(first: 5) { nodes { __typename ... on SubscriptionManualDiscount { id entitledLines { lines(first: 5) { nodes { id } } } } } } } }`, { id });
      assert.equal(data.subscriptionContract.id, `gid://shopify/SubscriptionContract/${target.legacyId}`);
      const [line] = data.subscriptionContract.lines.nodes;
      assert.match(line.variantId, /^gid:\/\/shopify\/ProductVariant\/\d+$/);
      assert.match(line.productId, /^gid:\/\/shopify\/Product\/\d+$/);
      assert.match(line.sellingPlanId, /^gid:\/\/shopify\/SellingPlan\/\d+$/);
      const reads = await contractRowsRead(sent);
      console.log(`subscriptionContract(${id.split("/").pop()}): ${reads.length} statement(s) read ${sum(reads)} contract row(s)`);
      assert.ok(sum(reads) <= 2, `read ${sum(reads)} contract rows: ${reads}`);
    }
  });

  test("customer.subscriptionContracts reads only that customer's contracts, and a page's catalogue ids in one query per table", async () => {
    const { data, sent } = await read(`query($id: ID!) { customer(id: $id) { subscriptionContracts(first: 5) { nodes { id lines(first: 5) { nodes { id variantId } } } } } }`, { id: customerGid });
    const nodes = data.customer.subscriptionContracts.nodes;
    assert.deepEqual(nodes.map((n: { id: string }) => n.id), all.filter((c) => c.customerId === target.customerId).slice(0, 5).map((c) => `gid://shopify/SubscriptionContract/${c.legacyId}`));
    assert.ok(nodes.every((n: any) => /^gid:\/\/shopify\/ProductVariant\/\d+$/.test(n.lines.nodes[0].variantId)));
    assert.equal(sent.filter((s) => s.text.includes(`"cm__variants"`)).length, 1, "the page's variant ids are read in one query");
    const reads = await contractRowsRead(sent);
    console.log(`customer.subscriptionContracts(first: 5): ${reads.length} statement(s) read ${sum(reads)} contract row(s) (customer holds ${customerCount})`);
    assert.ok(sum(reads) <= 6, `read ${sum(reads)} contract rows: ${reads}`);
  });

  test("subscriptionContracts(first: 10, sortKey: ID), and the page after it, read 11 contract rows a page (and one for the cursor)", async () => {
    const PAGE = `edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor }`;
    const page1 = await read(`{ subscriptionContracts(first: 10, sortKey: ID) { edges { cursor node { id lines(first: 1) { nodes { variantId } } } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } }`);
    assert.deepEqual({ edges: page1.data.subscriptionContracts.edges.map((e: any) => ({ cursor: e.cursor, node: { id: e.node.id } })), pageInfo: page1.data.subscriptionContracts.pageInfo },
      expectedPage(all, { first: 10, sortKey: "ID" }));
    assert.equal(page1.sent.filter((s) => s.text.includes(`"cm__variants"`)).length, 1, "the page's variant ids are read in one query");
    const reads1 = await contractRowsRead(page1.sent);
    const cursor = page1.data.subscriptionContracts.pageInfo.endCursor;
    const page2 = await read(`query($after: String) { subscriptionContracts(first: 10, after: $after, sortKey: ID) { ${PAGE} } }`, { after: cursor });
    assert.deepEqual(page2.data.subscriptionContracts, expectedPage(all, { first: 10, after: cursor, sortKey: "ID" }));
    const reads2 = await contractRowsRead(page2.sent);
    console.log(`subscriptionContracts(first: 10, sortKey: ID): ${JSON.stringify(reads1)}; (first: 10, after, sortKey: ID): ${JSON.stringify(reads2)} contract rows scanned per statement`);
    assert.deepEqual(reads1, [11]);
    assert.deepEqual([...reads2].sort((a, b) => a - b), [1, 11], "the cursor's row, then the page's 11");
  });

  test("subscriptionContracts(first: 10) in its default CREATED_AT order returns 11 contract rows a page", async () => {
    // No index orders a shop's contracts by created_at (db/0012 has (org_id, legacy_id) and (org_id, customer_id, legacy_id)), so Postgres reads the
    // shop's contracts to sort them; it hands back only the page and the one row that says there is another.
    const page1 = await read(`{ subscriptionContracts(first: 10) { edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } }`);
    assert.deepEqual(page1.data.subscriptionContracts, expectedPage(all, { first: 10 }));
    const s1 = await contractStatements(page1.sent);
    const cursor = page1.data.subscriptionContracts.pageInfo.endCursor;
    const page2 = await read(`query($after: String) { subscriptionContracts(first: 10, after: $after) { edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } }`, { after: cursor });
    assert.deepEqual(page2.data.subscriptionContracts, expectedPage(all, { first: 10, after: cursor }));
    const s2 = await contractStatements(page2.sent);
    console.log(`subscriptionContracts(first: 10) [CREATED_AT]: ${JSON.stringify(s1)}; (after): ${JSON.stringify(s2)}`);
    assert.deepEqual(s1.map((x) => x.returned), [11]);
    assert.deepEqual(s2.map((x) => x.returned).sort((a, b) => a - b), [1, 11]);
  });

  test("every page, sort, direction and search pages exactly as the in-memory list did", async () => {
    const shapes: (PageArgs & { query?: string; sortKey?: string })[] = [];
    for (const sortKey of [undefined, "ID", "CREATED_AT", "UPDATED_AT", "STATUS"]) {
      for (const reverse of [false, true]) {
        for (const query of [undefined, "status:active", "paused OR status:fail*", "-status:cancelled last_billing_attempt_error_type:payment_error",
          `id:${all[40].legacyId} OR id:gid://shopify/SubscriptionContract/${all[41].id}`, "created_at:>=2026-01-01T00:00:00.020Z updated_at:<2026-06-01T05:00:00Z", "nosuchfield:x"]) {
          shapes.push({ first: 23, sortKey, reverse, query }, { last: 19, sortKey, reverse, query });
        }
      }
    }
    for (const shape of shapes) {
      // Walk forward (or back, for `last`) through every page, then step once the other way from the middle.
      const forward = shape.first != null;
      let cursor: string | null = null as string | null;
      const seen: string[] = [];
      for (let i = 0; i < 60; i++) {
        const args: PageArgs & { query?: string; sortKey?: string } = { ...shape, ...(cursor ? (forward ? { after: cursor } : { before: cursor }) : {}) };
        const { data } = await read(`query($first: Int, $last: Int, $after: String, $before: String, $reverse: Boolean, $sortKey: SubscriptionContractsSortKeys, $query: String) {
          subscriptionContracts(first: $first, last: $last, after: $after, before: $before, reverse: $reverse, sortKey: $sortKey, query: $query) {
            edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } }`, args as Json);
        assert.deepEqual(data.subscriptionContracts, expectedPage(all, args), JSON.stringify(args));
        seen.push(...data.subscriptionContracts.edges.map((e: any) => e.node.id));
        const info = data.subscriptionContracts.pageInfo;
        if (!(forward ? info.hasNextPage : info.hasPreviousPage)) break;
        cursor = forward ? info.endCursor : info.startCursor;
      }
      assert.equal(new Set(seen).size, seen.length, `no contract shown twice: ${JSON.stringify(shape)}`);
      if (shape.query !== "nosuchfield:x") assert.ok(seen.length > 0, `the search finds contracts: ${JSON.stringify(shape)}`);
      assert.equal(seen.length, expectedPage(all, { ...shape, first: 250, last: undefined }).edges.length, `every contract shown: ${JSON.stringify(shape)}`);
    }
    // A cursor from another list (a customer's contract while searching for paused ones) and a cursor naming no contract are ignored, as before.
    const notPaused = all.find((c) => c.status !== "paused")!;
    const stray = Buffer.from(JSON.stringify({ k: "SubscriptionContract", i: String(notPaused.legacyId) })).toString("base64url");
    const none = Buffer.from(JSON.stringify({ k: "SubscriptionContract", i: "1" })).toString("base64url");
    for (const args of [{ first: 5, after: stray, query: "status:paused" }, { first: 5, after: none }, { last: 5, before: none }, { first: 3, last: 2, after: stray }]) {
      const { data } = await read(`query($first: Int, $last: Int, $after: String, $before: String, $query: String) {
        subscriptionContracts(first: $first, last: $last, after: $after, before: $before, query: $query) { edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } }`, args as Json);
      assert.deepEqual(data.subscriptionContracts, expectedPage(all, args), JSON.stringify(args));
    }
  });

  test("a customer's contracts page as the in-memory list did, forward and back", async () => {
    const mine = all.filter((c) => c.customerId === target.customerId);
    const other = all.find((c) => c.customerId !== target.customerId)!;
    const strayCursor = Buffer.from(JSON.stringify({ k: "SubscriptionContract", i: String(other.legacyId) })).toString("base64url");
    const midCursor = Buffer.from(JSON.stringify({ k: "SubscriptionContract", i: String(mine[3].legacyId) })).toString("base64url");
    for (const args of [{ first: 4 }, { first: 4, after: midCursor }, { last: 3, before: midCursor }, { first: 4, reverse: true, after: midCursor }, { first: 4, after: strayCursor }, { last: 2 }]) {
      const { data } = await read(`query($id: ID!, $first: Int, $last: Int, $after: String, $before: String, $reverse: Boolean) { customer(id: $id) {
        subscriptionContracts(first: $first, last: $last, after: $after, before: $before, reverse: $reverse) { edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } } }`,
      { id: customerGid, ...args } as Json);
      assert.deepEqual(data.customer.subscriptionContracts, expectedPage(mine, args, "ID"), JSON.stringify(args));
    }
  });
});
