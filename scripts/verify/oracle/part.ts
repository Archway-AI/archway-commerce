// The comparisons of `pnpm verify oracle`, run by scripts/verify/oracle/cli.ts after the fixtures were imported through
// scripts/import-shopify/cli.ts into a running engine. Each reads the engine only through its public interfaces (the admin API, Admin GraphQL, the
// reports routes, the Storefront GraphQL endpoint, the erasure route) and returns how many things it compared and one row per difference.
import { createHash } from "node:crypto";
import { orderNumberOf } from "./anonymize.ts";
import {
  bucketSales, catalogOf, compareCustomers, compareMoney, compareSales, customerToErase, filterCollection, filterSets, loadExport, minorOf, MONEY_FIELDS, rangeOf,
  salesEvents, SALES_METRICS, shopifyCustomers, shopifyMoney, type CustomerFacts, type Difference, type Export, type MoneyFacts, type SalesRow,
} from "./model.ts";

export type PartResult = { schema: 1; part: string; compared: number; differences: Difference[]; notes: string[] };
export const PARTS = ["money", "analytics", "catalog", "customers", "erase"] as const;

type Engine = {
  admin: (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;
  adminGraphql: (query: string, variables?: Record<string, unknown>) => Promise<any>;
  storefront: (query: string, variables?: unknown) => Promise<any>;
};

export function engineAt(url: string, org: string, adminToken: string, storefrontToken = ""): Engine {
  const base = url.replace(/\/+$/, "");
  return {
    async admin(method, path, body) {
      const res = await fetch(`${base}/admin/v1/orgs/${org}${path}`, { method, headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: await res.json().catch(() => null) };
    },
    async adminGraphql(query, variables) {
      const res = await fetch(`${base}/admin/api/2026-10/graphql.json`, { method: "POST", headers: { "x-shopify-access-token": adminToken, "content-type": "application/json" }, body: JSON.stringify({ query, variables }) });
      return res.json();
    },
    async storefront(query, variables) {
      const res = await fetch(`${base}/api/2026-10/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": storefrontToken }, body: JSON.stringify({ query, variables }) });
      return res.json();
    },
  };
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const SHIPPING = "query($id: ID!) { order(id: $id) { totalShippingPriceSet { shopMoney { amount currencyCode } } } }";

/**
 * The engine's view of one order, in the oracle's money fields. Shipping is the engine's Admin GraphQL totalShippingPriceSet, the field Shopify's
 * figure is: on a taxesIncluded order both hold the shipping's tax (#1009: 12.00). The order read's shippingMinor is the stored net (10.00), compared
 * as shipping_net.
 */
async function engineOrder(e: Engine, name: string): Promise<MoneyFacts | undefined> {
  const n = orderNumberOf({ name });
  if (n === undefined) return undefined;
  const r = await e.admin("GET", `/orders/${n}`);
  if (r.status !== 200) return undefined;
  const t = r.json.order.totals;
  const shown = await e.adminGraphql(SHIPPING, { id: `gid://shopify/Order/${r.json.order.legacyId}` });
  return {
    total: num(t.totalMinor), tax: num(t.taxMinor), discount: num(t.discountMinor), shipping: minorOf(shown?.data?.order?.totalShippingPriceSet, r.json.order.currency),
    shipping_net: num(t.shippingMinor), refunded: num(t.refundedMinor),
    net_payment: num(t.capturedMinor)! - num(t.refundedMinor)!, current_total: num(r.json.order.currentTotalMinor),
  };
}

async function money(x: Export, e: Engine): Promise<PartResult> {
  const shopify = shopifyMoney(x);
  const engine = new Map<string, MoneyFacts | undefined>();
  for (const name of shopify.keys()) engine.set(name, await engineOrder(e, name));
  return { schema: 1, part: "money", compared: shopify.size, differences: compareMoney(shopify, engine), notes: [`fields compared per order: ${MONEY_FIELDS.join(", ")} (Shopify: totalPriceSet, totalTaxSet, totalDiscountsSet, totalShippingPriceSet, totalRefundedSet, netPaymentSet, currentTotalPriceSet)`] };
}

async function engineSales(e: Engine, interval: "day" | "month" | "total", range: { from: string; to: string }, tz: string): Promise<Map<string, SalesRow>> {
  const r = await e.admin("GET", `/reports/sales?from=${range.from}&to=${range.to}&interval=${interval}&timezone=${encodeURIComponent(tz)}`);
  if (r.status !== 200) throw new Error(`GET /reports/sales answered ${r.status}`);
  return new Map((r.json.rows as any[]).map((row) => [String(row.date), Object.fromEntries(SALES_METRICS.map((m) => [m, Number(m === "shipping" ? row.shipping_charges : row[m] ?? 0)])) as SalesRow]));
}

async function analytics(x: Export, e: Engine, tz: string): Promise<PartResult> {
  const events = salesEvents(x);
  const range = rangeOf(events, tz);
  if (!range) return { schema: 1, part: "analytics", compared: 0, differences: [], notes: ["the export has no sales"] };
  const differences: Difference[] = [];
  let compared = 0;
  for (const interval of ["day", "month"] as const) {
    const shopify = bucketSales(events, interval, tz);
    compared += shopify.size;
    differences.push(...compareSales(interval, shopify, await engineSales(e, interval, range, tz)));
  }
  return { schema: 1, part: "analytics", compared, differences, notes: [`range ${range.from} to ${range.to} in ${tz}; engine: GET /reports/sales (src/reports/reports.ts); Shopify: computed from the export's orders, refunds, returns and edits (model.ts salesEvents)`] };
}

const COLLECTION = `query ($h: String!, $f: [ProductFilter!]) { collection(handle: $h) { products(first: 250, filters: $f) { nodes { handle } } } }`;

/** A metafield value never goes into a difference row (REPORT.md travels): the row says which values differ by a short digest of each. */
const digestOf = (v: string | undefined) => (v === undefined ? null : `value sha256:${createHash("sha256").update(v).digest("hex").slice(0, 8)}`);
export function metafieldRow(handle: string, name: string, shopify: string, engine: string | undefined): Difference {
  return { key: handle, field: `metafield ${name}`, shopify: digestOf(shopify), engine: digestOf(engine), difference: null };
}
/** A filter set as a row key, with every metafield value replaced by its digest. */
export function filterKey(handle: string, filters: unknown[]): string {
  return `${handle} ${JSON.stringify(filters.map((f) => { const m = (f as { productMetafield?: { value: string } }).productMetafield; return m ? { productMetafield: { ...m, value: digestOf(m.value) } } : f; }))}`;
}

async function catalog(x: Export, e: Engine): Promise<PartResult> {
  const { products, collections } = catalogOf(x);
  const differences: Difference[] = [];
  let compared = 0;
  for (const p of products) {
    compared++;
    const r = await e.admin("GET", `/products?handle=${encodeURIComponent(p.handle)}`);
    const got = r.status === 200 ? r.json.product : null;
    if (!got) { differences.push({ key: p.handle, field: "imported", shopify: "yes", engine: "no", difference: null }); continue; }
    if (got.variants.length !== p.variants.length) differences.push({ key: p.handle, field: "variants", shopify: p.variants.length, engine: got.variants.length, difference: got.variants.length - p.variants.length });
    const engineMeta = Object.fromEntries((got.metafields as any[]).map((m) => [`${m.namespace}.${m.key}`, String(m.value)]));
    for (const [k, v] of Object.entries(p.metafields)) if (engineMeta[k] !== v) differences.push(metafieldRow(p.handle, k, v, engineMeta[k]));
    const prices = got.variants.map((v: any) => v.priceMinor).sort((a: number, b: number) => a - b).join(","), want = p.variants.map((v) => v.price).sort((a, b) => a - b).join(",");
    if (prices !== want) differences.push({ key: p.handle, field: "variant prices", shopify: want, engine: prices, difference: null });
  }
  for (const c of collections) {
    for (const filters of filterSets(products)) {
      compared++;
      const want = filterCollection(products, c.products, filters);
      const r = await e.storefront(COLLECTION, { h: c.handle, f: filters });
      const key = filterKey(c.handle, filters);
      if (r.errors || !r.data?.collection) { differences.push({ key, field: "query", shopify: want.join(" "), engine: r.errors ? "error" : "no collection", difference: null }); continue; }
      const got = (r.data.collection.products.nodes as any[]).map((n) => String(n.handle).toLowerCase()).sort();
      if (got.join(" ") !== want.join(" ")) differences.push({ key, field: "handles", shopify: want.join(" ") || "(none)", engine: got.join(" ") || "(none)", difference: got.length - want.length });
    }
  }
  return { schema: 1, part: "catalog", compared, differences, notes: [`${products.length} products and ${collections.length} collections; filters through the real Storefront GraphQL endpoint (collection.products(filters:)); expectations from model.ts filterCollection`] };
}

async function engineCustomer(e: Engine, email: string): Promise<(Omit<CustomerFacts, "key" | "email"> & { id: string }) | undefined> {
  const r = await e.admin("GET", `/customers?q=${encodeURIComponent(email)}&includeStats=true`);
  const c = (r.json?.customers as any[] | undefined)?.find((x) => String(x.email).toLowerCase() === email);
  if (!c) return undefined;
  const detail = await e.admin("GET", `/customers/${c.id}`);
  return {
    id: c.id, ordersCount: num(c.ordersCount), totalSpent: num(c.totalSpentMinor), tags: [...(c.tags ?? [])].map(String).sort().join(", "),
    acceptsMarketing: c.acceptsMarketing === true, addresses: (detail.json?.addresses ?? []).length,
  };
}

async function customers(x: Export, e: Engine): Promise<PartResult> {
  const shopify = shopifyCustomers(x);
  const engine = new Map<string, Omit<CustomerFacts, "key" | "email"> | undefined>();
  for (const c of shopify) engine.set(c.email, await engineCustomer(e, c.email));
  return { schema: 1, part: "customers", compared: shopify.length, differences: compareCustomers(shopify, engine), notes: ["Shopify: numberOfOrders, amountSpent, tags, emailMarketingConsent, addresses; engine: GET /customers?includeStats=true and GET /customers/:id"] };
}

/** Everything about money and reports the erasure must leave alone: every order's totals and the sales report, day by day. */
async function moneySnapshot(x: Export, e: Engine, tz: string): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  for (const name of shopifyMoney(x).keys()) {
    const o = await engineOrder(e, name);
    for (const f of MONEY_FIELDS) out.set(`order ${name} ${f}`, o ? o[f] : null);
  }
  const range = rangeOf(salesEvents(x), tz);
  if (range) for (const interval of ["day", "total"] as const) for (const [date, row] of await engineSales(e, interval, range, tz)) for (const m of SALES_METRICS) out.set(`report ${interval} ${date} ${m}`, row[m]);
  return out;
}

async function erase(x: Export, e: Engine, tz: string): Promise<PartResult> {
  const target = customerToErase(x);
  if (!target) return { schema: 1, part: "erase", compared: 0, differences: [], notes: ["the export has no customer to erase"] };
  const found = await engineCustomer(e, target.email);
  if (!found) return { schema: 1, part: "erase", compared: 0, differences: [{ key: target.key, field: "imported", shopify: "yes", engine: "no", difference: null }], notes: [] };
  const theirOrders = [...shopifyMoney(x).keys()].filter((name) => (x.byType.get("Order") ?? []).some((o) => o.name === name && String(o.email ?? "").toLowerCase() === target.email));
  const before = await moneySnapshot(x, e, tz);
  const notes: string[] = [];
  let r = await e.admin("POST", `/customers/${found.id}/privacy/redact`, { by: "pnpm verify oracle", reason: "oracle erasure check" });
  if (r.status === 409) {
    // The engine refuses while an order of theirs still has to ship (src/customer/privacy.ts); `force` is the operator's answer to that.
    notes.push("the first request was refused with 409 (an order still to ship, src/customer/privacy.ts), as designed; erased again with force: true");
    r = await e.admin("POST", `/customers/${found.id}/privacy/redact`, { by: "pnpm verify oracle", reason: "oracle erasure check", force: true });
  }
  const differences: Difference[] = [];
  if (r.status !== 200 || r.json?.redacted !== true) differences.push({ key: target.key, field: "erasure", shopify: "redacted", engine: `HTTP ${r.status}`, difference: null });
  const after = await moneySnapshot(x, e, tz);
  for (const [k, v] of before) if (after.get(k) !== v) differences.push({ key: k, field: "unchanged by erasure", shopify: v, engine: after.get(k) ?? null, difference: v === null || after.get(k) == null ? null : after.get(k)! - v });
  const detail = await e.admin("GET", `/customers/${found.id}`);
  if (detail.json?.redacted !== true || detail.json?.email) differences.push({ key: target.key, field: "customer personal fields erased", shopify: "erased", engine: "still present", difference: null });
  for (const name of theirOrders) {
    const o = await e.admin("GET", `/orders/${orderNumberOf({ name })}`);
    if (String(o.json?.order?.email ?? "").toLowerCase() === target.email) differences.push({ key: name, field: "order email erased", shopify: "erased", engine: "still present", difference: null });
  }
  return {
    schema: 1, part: "erase", compared: before.size, differences,
    notes: [`erased customer ${target.key} (${theirOrders.length} orders) through POST /customers/:id/privacy/redact; compared ${before.size} money and report numbers before and after`, ...notes],
  };
}

export async function runPart(part: (typeof PARTS)[number], x: Export, e: Engine, tz: string): Promise<PartResult> {
  if (part === "money") return money(x, e);
  if (part === "analytics") return analytics(x, e, tz);
  if (part === "catalog") return catalog(x, e);
  if (part === "customers") return customers(x, e);
  return erase(x, e, tz);
}
