// Sorting by total uses the total each surface shows (Codex IS1REV2 P2). An imported order whose return kept a fee shows the stored total plus that
// fee (orders/imported-refunds.ts shopifyTotalMinor), so the list, its cursor, the CSV export and Admin GraphQL's TOTAL_PRICE must order it by that
// sum. #1026 paid 1,399.90 and kept a 110.00 fee on a return (shown 1,509.90); #1028 paid 1,450.00 with no fee. Both have the same processing time.
// A shop with no kept fee runs the same SQL as before, byte for byte.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUIDv7 } from "node:crypto";
import pg from "pg";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { orders } from "../db/schema.ts";
import { parseCsvRecords } from "../importer/csv.ts";
import { appApi } from "../importer/api.ts";
import { readInputs } from "../importer/files.ts";
import { runImport } from "../importer/run.ts";

type Row = Record<string, unknown>;
const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "CUR" } });
const order = (id: number, fields: Row) => ({
  id: `gid://shopify/Order/${id}`, name: `#${id}`, email: `sort${id}@example.com`, processedAt: "2026-06-30T10:00:00Z", currencyCode: "CUR",
  totalDiscountsSet: money("0.00"), totalShippingPriceSet: money("0.00"), totalTaxSet: money("0.00"), taxesIncluded: false, ...fields,
});
const line = (id: number, orderId: number, quantity: number, price: string) => ({
  id: `gid://shopify/LineItem/${id}`, __parentId: `gid://shopify/Order/${orderId}`, title: `Board ${id}`, quantity, originalUnitPriceSet: money(price), requiresShipping: true,
});
const sale = (id: number, amount: string) => ({ id: `gid://shopify/OrderTransaction/${id}`, kind: "SALE", status: "SUCCESS", gateway: "bogus", amountSet: money(amount) });
const rows = [
  order(1026, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("1509.90"), transactions: [sale(10261, "1399.90")],
    refunds: [{ id: "gid://shopify/Refund/10262", createdAt: "2026-07-02T10:00:00Z", totalRefundedSet: money("589.95"), refundLineItems: { nodes: [
      { lineItem: { id: "gid://shopify/LineItem/10263" }, quantity: 1, restockType: "RETURN", subtotalSet: money("699.95"), totalTaxSet: money("0.00") }] } }] }),
  line(10263, 1026, 2, "699.95"),
  order(1028, { displayFinancialStatus: "PAID", totalPriceSet: money("1450.00"), transactions: [sale(10281, "1450.00")] }),
  line(10283, 1028, 1, "1450.00"),
];

let s: MockShop;
const DAY = "created_at_min=2026-06-30&created_at_max=2026-06-30";
const get = async (path: string) => {
  const res = await s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  assert.equal(res.status, 200, path);
  return res;
};
const graphql = async (query: string) => {
  const res = await s.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "x-shopify-access-token": ADMIN_TOKEN, "content-type": "application/json" }, body: JSON.stringify({ query }),
  });
  const body = await res.json() as { data?: Row; errors?: unknown };
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data!;
};

/** Each REST page of one order, following the next cursor: the totals shown, in minor units. */
async function restTotals(sort: string, filter = DAY): Promise<string[]> {
  const shown: string[] = [];
  let cursor: string | null = null;
  do {
    const res = await get(`/orders?limit=1&sort=${sort}&${filter}${cursor ? `&cursor=${cursor}` : ""}`);
    const body = await res.json() as { orders: { totals: { totalMinor: string } }[]; pageInfo: { nextCursor: string | null } };
    assert.equal(body.orders.length, 1);
    shown.push(body.orders[0].totals.totalMinor);
    cursor = body.pageInfo.nextCursor;
  } while (cursor);
  return shown;
}

async function csvTotals(sort: string): Promise<string[]> {
  const { records } = parseCsvRecords(await (await get(`/orders/export.csv?sort=${sort}&${DAY}`)).text());
  return records.filter((r) => r.Total !== "").map((r) => r.Total);
}

/** Each GraphQL page of one order, following endCursor: the totals shown. */
async function graphqlTotals(reverse: boolean, query = "created_at:2026-06-30"): Promise<string[]> {
  const shown: string[] = [];
  let after: string | null = null;
  for (;;) {
    const data = await graphql(`{ orders(first: 1, sortKey: TOTAL_PRICE, reverse: ${reverse}, query: ${JSON.stringify(query)}${after ? `, after: ${JSON.stringify(after)}` : ""}) {
      nodes { totalPriceSet { shopMoney { amount } } } pageInfo { hasNextPage endCursor } } }`) as { orders: { nodes: { totalPriceSet: { shopMoney: { amount: string } } }[]; pageInfo: { hasNextPage: boolean; endCursor: string } } };
    shown.push(...data.orders.nodes.map((n) => n.totalPriceSet.shopMoney.amount));
    if (!data.orders.pageInfo.hasNextPage) return shown;
    after = data.orders.pageInfo.endCursor;
  }
}

/** The SQL text of the statements that sort orders by total, or read a cursor's total, while `run` runs. A row's column list is left out. */
async function totalSortSql(run: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;
  (pg.Client.prototype as unknown as { query: unknown }).query = function (this: unknown, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
    if (text?.includes('"cm__orders"') && /order by .*total_minor|array\[.*total_minor/s.test(text)) seen.push(text.replace(/^select (?:"[^"]+", )*"[^"]+" from /s, "select … from "));
    return original.apply(this, args);
  };
  try { await run(); } finally { (pg.Client.prototype as unknown as { query: unknown }).query = original; }
  return seen;
}

// Native-only control: three orders placed in this shop on 2026-05-01, read before anything is imported. NATIVE_SQL is what m1/v1 (5878b949) sends
// for these reads. Two share a total, so the number breaks the tie.
const native = (number: number, total: bigint, hour: number) => {
  const at = new Date(Date.UTC(2026, 4, 1, hour));
  return { orgId: s.orgId, id: randomUUIDv7(), legacyId: BigInt(8_100_000 + number), number, email: `native${number}@example.com`, currency: "USD",
    subtotalMinor: total, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: total, capturedMinor: total, refundedMinor: 0n, stripeAmountTotalMinor: total,
    stripeCheckoutSessionId: `cs_test_totsort_${number}`, financialStatus: "paid" as const, fulfillmentStatus: "unfulfilled" as const, status: "open" as const,
    placedAt: at, createdAt: at, updatedAt: at };
};
const NATIVE_REST = "created_at_min=2026-05-01&created_at_max=2026-05-01";
const NATIVE_GQL = "created_at:2026-05-01";
const nativeReads = async () => ({
  rest: [await restTotals("total_asc", NATIVE_REST), await restTotals("total_desc", NATIVE_REST)],
  gql: [await graphqlTotals(false, NATIVE_GQL), await graphqlTotals(true, NATIVE_GQL)],
});
const NATIVE_SQL: string[] = [
  "select \u2026 from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"created_at\" >= $2 and \"base\".\"cm__orders\".\"created_at\" <= $3) order by \"base\".\"cm__orders\".\"total_minor\" asc, \"base\".\"cm__orders\".\"number\" asc limit $4",
  "select \u2026 from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"created_at\" >= $2 and \"base\".\"cm__orders\".\"created_at\" <= $3 and (\"base\".\"cm__orders\".\"total_minor\", \"base\".\"cm__orders\".\"number\") > (select c.total_minor, c.number from \"base\".\"cm__orders\" as c where c.org_id = $4 and c.number = $5)) order by \"base\".\"cm__orders\".\"total_minor\" asc, \"base\".\"cm__orders\".\"number\" asc limit $6",
  "select \u2026 from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"created_at\" >= $2 and \"base\".\"cm__orders\".\"created_at\" <= $3 and (\"base\".\"cm__orders\".\"total_minor\", \"base\".\"cm__orders\".\"number\") > (select c.total_minor, c.number from \"base\".\"cm__orders\" as c where c.org_id = $4 and c.number = $5)) order by \"base\".\"cm__orders\".\"total_minor\" asc, \"base\".\"cm__orders\".\"number\" asc limit $6",
  "select \u2026 from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"created_at\" >= $2 and \"base\".\"cm__orders\".\"created_at\" <= $3) order by \"base\".\"cm__orders\".\"total_minor\" desc, \"base\".\"cm__orders\".\"number\" desc limit $4",
  "select \u2026 from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"created_at\" >= $2 and \"base\".\"cm__orders\".\"created_at\" <= $3 and (\"base\".\"cm__orders\".\"total_minor\", \"base\".\"cm__orders\".\"number\") < (select c.total_minor, c.number from \"base\".\"cm__orders\" as c where c.org_id = $4 and c.number = $5)) order by \"base\".\"cm__orders\".\"total_minor\" desc, \"base\".\"cm__orders\".\"number\" desc limit $6",
  "select \u2026 from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"created_at\" >= $2 and \"base\".\"cm__orders\".\"created_at\" <= $3 and (\"base\".\"cm__orders\".\"total_minor\", \"base\".\"cm__orders\".\"number\") < (select c.total_minor, c.number from \"base\".\"cm__orders\" as c where c.org_id = $4 and c.number = $5)) order by \"base\".\"cm__orders\".\"total_minor\" desc, \"base\".\"cm__orders\".\"number\" desc limit $6",
  "select \u2026 from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and coalesce((\"base\".\"cm__orders\".\"created_at\" >= $2::timestamptz and \"base\".\"cm__orders\".\"created_at\" < $3::timestamptz + interval '24 hours'), false)) order by \"base\".\"cm__orders\".\"total_minor\" asc, \"base\".\"cm__orders\".\"number\" asc limit $4",
  "select array[(\"base\".\"cm__orders\".\"total_minor\")::text, (\"base\".\"cm__orders\".\"number\")::text] from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"legacy_id\" = $2)",
  "select \u2026 from \"base\".\"cm__orders\" where ((\"base\".\"cm__orders\".\"org_id\" = $1 and coalesce((\"base\".\"cm__orders\".\"created_at\" >= $2::timestamptz and \"base\".\"cm__orders\".\"created_at\" < $3::timestamptz + interval '24 hours'), false)) and \n    (\"base\".\"cm__orders\".\"total_minor\", \"base\".\"cm__orders\".\"number\") > ($4, $5)\n  ) order by \"base\".\"cm__orders\".\"total_minor\" asc, \"base\".\"cm__orders\".\"number\" asc limit $6",
  "select array[(\"base\".\"cm__orders\".\"total_minor\")::text, (\"base\".\"cm__orders\".\"number\")::text] from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"legacy_id\" = $2)",
  "select \u2026 from \"base\".\"cm__orders\" where ((\"base\".\"cm__orders\".\"org_id\" = $1 and coalesce((\"base\".\"cm__orders\".\"created_at\" >= $2::timestamptz and \"base\".\"cm__orders\".\"created_at\" < $3::timestamptz + interval '24 hours'), false)) and \n    (\"base\".\"cm__orders\".\"total_minor\", \"base\".\"cm__orders\".\"number\") > ($4, $5)\n  ) order by \"base\".\"cm__orders\".\"total_minor\" asc, \"base\".\"cm__orders\".\"number\" asc limit $6",
  "select \u2026 from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and coalesce((\"base\".\"cm__orders\".\"created_at\" >= $2::timestamptz and \"base\".\"cm__orders\".\"created_at\" < $3::timestamptz + interval '24 hours'), false)) order by \"base\".\"cm__orders\".\"total_minor\" desc, \"base\".\"cm__orders\".\"number\" desc limit $4",
  "select array[(\"base\".\"cm__orders\".\"total_minor\")::text, (\"base\".\"cm__orders\".\"number\")::text] from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"legacy_id\" = $2)",
  "select \u2026 from \"base\".\"cm__orders\" where ((\"base\".\"cm__orders\".\"org_id\" = $1 and coalesce((\"base\".\"cm__orders\".\"created_at\" >= $2::timestamptz and \"base\".\"cm__orders\".\"created_at\" < $3::timestamptz + interval '24 hours'), false)) and \n    (\"base\".\"cm__orders\".\"total_minor\", \"base\".\"cm__orders\".\"number\") < ($4, $5)\n  ) order by \"base\".\"cm__orders\".\"total_minor\" desc, \"base\".\"cm__orders\".\"number\" desc limit $6",
  "select array[(\"base\".\"cm__orders\".\"total_minor\")::text, (\"base\".\"cm__orders\".\"number\")::text] from \"base\".\"cm__orders\" where (\"base\".\"cm__orders\".\"org_id\" = $1 and \"base\".\"cm__orders\".\"legacy_id\" = $2)",
  "select \u2026 from \"base\".\"cm__orders\" where ((\"base\".\"cm__orders\".\"org_id\" = $1 and coalesce((\"base\".\"cm__orders\".\"created_at\" >= $2::timestamptz and \"base\".\"cm__orders\".\"created_at\" < $3::timestamptz + interval '24 hours'), false)) and \n    (\"base\".\"cm__orders\".\"total_minor\", \"base\".\"cm__orders\".\"number\") < ($4, $5)\n  ) order by \"base\".\"cm__orders\".\"total_minor\" desc, \"base\".\"cm__orders\".\"number\" desc limit $6",
];
let nativeBefore: { sql: string[]; pages: Awaited<ReturnType<typeof nativeReads>> };

before(async () => {
  s = await mockShop("totsort");
  await s.db.insert(orders).values([native(5001, 150990n, 9), native(5002, 145000n, 10), native(5003, 150990n, 11)]);
  let pages!: Awaited<ReturnType<typeof nativeReads>>;
  const sql = await totalSortSql(async () => { pages = await nativeReads(); });
  nativeBefore = { sql, pages };
  const { rows: [{ currency }] } = await s.t_pool_rows_raw("select currency from base.cm__shops limit 1");
  const text = rows.map((r) => JSON.stringify(r).replaceAll("CUR", String(currency))).join("\n");
  const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, String(currency), () => text);
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(s.app, s.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false });
  assert.deepEqual(report.errors, []);
});
after(async () => { await s.dropAll(); });

describe("sorting by total uses the shown total of an imported order that kept a return fee", () => {
  test("REST GET /orders, one order a page across the cursor: ascending and descending", async () => {
    assert.deepEqual(await restTotals("total_asc"), ["145000", "150990"]);
    assert.deepEqual(await restTotals("total_desc"), ["150990", "145000"]);
  });

  test("GET /orders/export.csv: ascending and descending", async () => {
    assert.deepEqual(await csvTotals("total_asc"), ["1450.00", "1509.90"]);
    assert.deepEqual(await csvTotals("total_desc"), ["1509.90", "1450.00"]);
  });

  test("Admin GraphQL orders(sortKey: TOTAL_PRICE), one order a page across endCursor: ascending and reversed", async () => {
    assert.deepEqual((await graphqlTotals(false)).map(Number), [1450, 1509.9]);
    assert.deepEqual((await graphqlTotals(true)).map(Number), [1509.9, 1450]);
  });

  test("a native-only shop sends m1/v1's SQL text byte for byte, and its pages keep their order once an import kept a fee", async () => {
    assert.deepEqual(nativeBefore.sql, NATIVE_SQL);
    const want = { rest: [["145000", "150990", "150990"], ["150990", "150990", "145000"]], gql: [["1450.0", "1509.9", "1509.9"], ["1509.9", "1509.9", "1450.0"]] };
    assert.deepEqual(nativeBefore.pages, want);
    assert.deepEqual(await nativeReads(), want);
  });
});
