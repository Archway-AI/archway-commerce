// Imports the differential's cases with one checkout's code and reads what its surfaces show, with that checkout's code or another's. A checkout
// is a directory with the commerce tree (m1/v1's, or this one): its modules are loaded from it, so m1/v1's code runs as m1/v1 ran it.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { apiBody, bulkRecords, csvHeader, csvRows, type Case, type Currency, type Emission } from "./cases.ts";

type Json = Record<string, any>;
export type Loader = (rel: string) => Promise<any>;
export const loaderOf = (checkout: string): Loader => (rel) => import(pathToFileURL(resolve(checkout, rel)).href);

/** Every money figure a surface shows of one order, by path: Admin GraphQL's Order and its line items, and the orders/updated webhook body. */
export type Shown = Record<string, string>;

/**
 * A shop of one currency with the cases imported by `load`'s code. done() drops its test database. `apiSubtotal` says whether that code's import
 * API takes subtotalMinor: m1/v1's refuses a field it does not know, so a source could not have sent it one.
 */
export async function importCases(load: Loader, currency: Currency, cases: Case[], tag: string, apiSubtotal: boolean) {
  const { orderWorld, ADMIN_TOKEN } = await load("src/orders/test-support.ts");
  const { shops } = await load("src/db/schema.ts");
  const { eq } = await load("node_modules/drizzle-orm/index.js");
  const { appApi } = await load("src/importer/api.ts");
  const { readInputs } = await load("src/importer/files.ts");
  const { runImport } = await load("src/importer/run.ts");
  const { settleBackgroundEmails } = await load("src/email/deliver.ts");
  const knows = { subtotalMinor: apiSubtotal };
  const w = await orderWorld(tag);
  await w.db.update(shops).set({ currency, country: currency === "JPY" ? "JP" : "US" }).where(eq(shops.orgId, w.shop.orgId));
  const run = async (drafts: Json) => {
    if (drafts.errors.length) throw new Error(`read errors: ${JSON.stringify(drafts.errors)}`);
    const report = await runImport(drafts, { api: appApi(w.app, w.shop.orgId, ADMIN_TOKEN), dryRun: false, by: "differential", record: false });
    if (report.errors.length) throw new Error(`import errors: ${JSON.stringify(report.errors)}`);
  };
  const csv = cases.filter((c) => c.emission.route === "csv");
  const files = new Map<string, Case[]>();
  for (const c of csv) {
    const header = csvHeader(c.emission as Extract<Emission, { route: "csv" }>).join(",");
    files.set(header, [...(files.get(header) ?? []), c]);
  }
  for (const [header, group] of files) {
    const text = [header, ...group.flatMap(csvRows)].join("\n") + "\n";
    await run(readInputs({ orders: ["orders.csv"] }, currency, () => text).drafts);
  }
  const bulk = cases.filter((c) => c.emission.route === "bulk");
  if (bulk.length) {
    const text = bulk.flatMap(bulkRecords).map((r) => JSON.stringify(r)).join("\n") + "\n";
    await run(readInputs({ bulk: ["bulk.jsonl"] }, currency, () => text).drafts);
  }
  for (const c of cases.filter((x) => x.emission.route === "api")) {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/import`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(apiBody(c, knows)),
    });
    if (res.status !== 200 && res.status !== 201) throw new Error(`import API #${c.order.n}: ${res.status} ${await res.text()}`);
  }
  await settleBackgroundEmails();
  return { url: w.t.url as string, orgId: w.shop.orgId as string, done: () => w.done() as Promise<void> };
}

const MONEY_KEY = /price|discount|tax|total|subtotal|amount|refund/i;
/** The money leaves of a JSON value, by path: strings and numbers under a money-named key, as the surface writes them. */
function leaves(value: unknown, path: string, out: Shown, money = false) {
  if (Array.isArray(value)) value.forEach((v, i) => leaves(v, `${path}[${i}]`, out, money));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) leaves(v, path ? `${path}.${k}` : k, out, money || MONEY_KEY.test(k));
  else if (money && (typeof value === "string" || typeof value === "number") && /^-?\d+(\.\d+)?$/.test(String(value))) out[path] = String(value);
}

/**
 * The money leaves of a line's rows, by the line's name. The importer may store a line as two rows (writes.ts orderMoney), listed in an order
 * their random ids decide: a field that adds up over rows (a total, a discount, a tax) is their sum, any other (a unit price) is each row's, from
 * the lowest, so m1/v1's and the head's rows line up.
 */
function lineLeaves(rows: Json[], prefix: string, out: Shown) {
  const byName = new Map<string, Shown[]>();
  for (const row of rows) {
    const shown: Shown = {};
    leaves(row, "", shown);
    byName.set(String(row.name), [...(byName.get(String(row.name)) ?? []), shown]);
  }
  for (const [name, shown] of byName) {
    for (const key of new Set(shown.flatMap((x) => Object.keys(x)))) {
      const values = shown.map((x) => x[key]).filter((v) => v !== undefined).map(Number);
      if (ADDS_UP.test(key)) out[`${prefix}[${name}].${key}`] = (Math.round(values.reduce((a, b) => a + b, 0) * 100) / 100).toString();
      else values.sort((a, b) => a - b).forEach((v, i) => { out[`${prefix}[${name}#${i}].${key}`] = v.toString(); });
    }
  }
}
const ADDS_UP = /total|tax_lines|discount_allocations|pre_tax/i;

/** Admin GraphQL's Order money fields the readers compute; each with its shop and presentment amounts. */
const SET = "{ shopMoney { amount } presentmentMoney { amount } }";
const ORDER_QUERY = `query($id: ID!) { order(id: $id) {
  subtotalPriceSet ${SET} currentSubtotalPriceSet ${SET} totalDiscountsSet ${SET} totalShippingPriceSet ${SET} totalTaxSet ${SET}
  totalPriceSet ${SET} currentTotalPriceSet ${SET} totalRefundedSet ${SET}
  lineItems(first: 20) { nodes { name quantity originalUnitPriceSet ${SET} originalTotalSet ${SET} discountedUnitPriceSet ${SET} discountedTotalSet ${SET} totalDiscountSet ${SET} } }
} }`;

/**
 * What `load`'s code shows of every imported order in the database: Admin GraphQL's Order and the orders/updated webhook, flattened to money
 * paths ("graphql.subtotalPriceSet.shopMoney.amount", "hook.subtotal_price", ...), and the row each order is stored as.
 */
export async function readShown(load: Loader, url: string, orgId: string) {
  const { createDb } = await load("src/db/client.ts");
  const { adminRoutes } = await load("src/admin/routes.ts");
  const { adminGraphqlRoutes } = await load("src/admin-graphql/routes.ts");
  const { runtimeFor } = await load("src/governance/runtime.ts");
  const { standaloneGovernance } = await load("src/governance/standalone.ts");
  const { onServerError } = await load("src/ops/http.ts");
  const { API_VERSION } = await load("src/http/api-version.ts");
  const { renderPayload } = await load("src/events/shopify/render.ts");
  await load("src/events/shopify/orders.ts");
  const { ADMIN_TOKEN } = await load("src/orders/test-support.ts");
  const { Hono } = await load("node_modules/hono/dist/index.js");
  const { pool, db } = createDb(url);
  try {
    const runtime = runtimeFor(db, standaloneGovernance(db), {});
    const app = new Hono();
    app.onError(onServerError);
    app.route("/", adminRoutes(db, { runtime }));
    app.route("/", adminGraphqlRoutes(db, { runtime, cost: { maxSingleQueryCost: 50_000, maximumAvailable: 1_000_000, restoreRate: 100_000 } }));
    const rows = (await pool.query(
      `select o.id, o.legacy_id::text as legacy, o.display_name, o.subtotal_minor::text, o.discount_minor::text, o.shipping_minor::text,
         o.shipping_tax_minor::text, o.tax_minor::text, o.total_minor::text, o.taxes_included, o.shopify_history,
         (select json_agg(json_build_object('q', l.quantity, 'unit', l.unit_price_minor::text, 'disc', l.discount_minor::text, 'tax', l.tax_minor::text) order by l.unit_price_minor, l.quantity, l.discount_minor)
            from base.cm__order_lines l where l.org_id = o.org_id and l.order_id = o.id) as lines,
         (select json_agg(json_build_object('q', r.quantity, 'amount', r.amount_minor::text, 'sub', r.subtotal_minor::text, 'tax', r.tax_minor::text) order by r.subtotal_minor, r.quantity)
            from base.cm__refund_lines r where r.org_id = o.org_id and r.order_id = o.id) as refund_lines
       from base.cm__orders o where o.org_id = $1 order by o.display_name`, [orgId],
    )).rows as Json[];
    const out: Record<string, { shown: Shown; stored: Json; history: unknown; id: string }> = {};
    for (const r of rows) {
      const res = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
        body: JSON.stringify({ query: ORDER_QUERY, variables: { id: `gid://shopify/Order/${r.legacy}` } }),
      });
      const body = (await res.json()) as Json;
      if (body.errors) throw new Error(`Admin GraphQL on ${r.display_name}: ${JSON.stringify(body.errors)}`);
      const hook = await renderPayload({ db, orgId, topic: "orders/updated", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date("2026-12-14T00:00:00Z") }, { id: r.legacy });
      const shown: Shown = {};
      const { lineItems, ...order } = body.data.order as Json;
      leaves(order, "graphql", shown);
      lineLeaves(lineItems.nodes as Json[], "graphql.lineItems", shown);
      // The webhook's line items and shipping lines by name, not position: m1/v1 and the head may list split rows in another order.
      leaves({ ...(hook as Json), line_items: undefined, shipping_lines: undefined, refunds: undefined }, "hook", shown);
      lineLeaves((hook as Json).line_items ?? [], "hook.line_items", shown);
      for (const [i, s] of ((hook as Json).shipping_lines ?? []).entries()) leaves(s, `hook.shipping_lines[${i}]`, shown);
      const { shopify_history: history, id, legacy: _legacy, ...stored } = r;
      out[r.display_name] = { shown, stored, history, id };
    }
    return out;
  } finally {
    await pool.end();
  }
}

/** Writes an order's shopify_history as another checkout stored it (an order m1/v1 imported, read by the head). */
export async function setHistory(load: Loader, url: string, orgId: string, histories: Record<string, unknown>) {
  const { createDb } = await load("src/db/client.ts");
  const { pool } = createDb(url);
  try {
    for (const [name, history] of Object.entries(histories)) {
      const res = await pool.query("update base.cm__orders set shopify_history = $3 where org_id = $1 and display_name = $2", [orgId, name, JSON.stringify(history)]);
      if (res.rowCount !== 1) throw new Error(`no order ${name} to set the history of`);
    }
  } finally {
    await pool.end();
  }
}
